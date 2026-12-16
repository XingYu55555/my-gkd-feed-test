import { Agent, type Dispatcher, request } from "undici";
import {
  ErrorCode,
  type GitHubApiPort,
  type GitHubContentItem,
  type GitHubRateLimitInfo,
  type GitHubReleaseAsset,
  type GitHubRepoMetaResult,
  type GitHubSearchRepoItem,
  type IsoDateTime,
  IsoDateTimeSchema,
  IsolatedError,
  type LoggerPort,
  type RepoSlug
} from "../../contracts/index.js";

export interface GitHubRestAdapterOptions {
  readonly token?: string;
  readonly apiBaseUrl?: string;
  readonly userAgent?: string;
  readonly timeoutMs?: number;
  readonly logger?: LoggerPort;
  readonly dispatcher?: Dispatcher;
}

const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

function getSingleHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const val = headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val) && typeof val[0] === "string") return val[0];
  return undefined;
}

function parseGitHubJson(bodyText: string, context: string): unknown {
  try {
    return JSON.parse(bodyText) as unknown;
  } catch (err) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_JSON5,
      `GitHub API ${context} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      undefined,
      err
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function failMalformedPayload(context: string, detail: string): never {
  throw new IsolatedError(
    ErrorCode.ERR_INVALID_JSON5,
    `GitHub API ${context} returned malformed payload: ${detail}`
  );
}

function readBooleanField(
  obj: Record<string, unknown>,
  key: string,
  context: string,
  required: boolean
): boolean {
  const val = obj[key];
  if (val === undefined) {
    if (required) {
      failMalformedPayload(context, `missing boolean field '${key}'`);
    }
    return false;
  }
  if (typeof val !== "boolean") {
    failMalformedPayload(context, `expected boolean for '${key}', got ${typeof val}`);
  }
  return val;
}

function readNonNegativeSafeIntField(
  obj: Record<string, unknown>,
  key: string,
  context: string
): number {
  const val = obj[key];
  if (val === undefined) return 0;
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
    failMalformedPayload(context, `expected non-negative safe integer for '${key}'`);
  }
  return val;
}

function readOptionalIsoDateTimeField(
  obj: Record<string, unknown>,
  key: string,
  context: string
): IsoDateTime | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    failMalformedPayload(
      context,
      `expected ISO datetime string or null for '${key}', got ${typeof val}`
    );
  }
  const parsed = IsoDateTimeSchema.safeParse(val);
  if (!parsed.success) {
    failMalformedPayload(context, `expected valid ISO datetime for '${key}'`);
  }
  return parsed.data;
}

function readOptionalNonEmptyStringField(
  obj: Record<string, unknown>,
  key: string,
  context: string,
  fallback: string
): string {
  const val = obj[key];
  if (val === undefined || val === null) return fallback;
  if (typeof val !== "string") {
    failMalformedPayload(context, `expected string for '${key}', got ${typeof val}`);
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function readOptionalNullableStringField(
  obj: Record<string, unknown>,
  key: string,
  context: string
): string | undefined {
  const val = obj[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    failMalformedPayload(context, `expected string or null for '${key}', got ${typeof val}`);
  }
  return val;
}

function throwExternalAbort(signal: AbortSignal): never {
  const reason = signal.reason;
  if (reason instanceof IsolatedError) throw reason;
  if (reason instanceof Error) throw reason;
  throw new IsolatedError(ErrorCode.ERR_TIMEOUT, "GitHub API request aborted by caller signal");
}
export class GitHubRestAdapter implements GitHubApiPort {
  private readonly token: string | undefined;
  private readonly apiBaseUrl: string;
  private readonly apiBaseOrigin: string;
  private readonly apiBaseHost: string;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly logger: LoggerPort | undefined;
  private readonly dispatcher: Dispatcher;
  private readonly ownsDispatcher: boolean;
  private rateLimit: GitHubRateLimitInfo | null = null;

  constructor(options: GitHubRestAdapterOptions = {}) {
    const trimmedToken = options.token?.trim();
    this.token = trimmedToken && trimmedToken.length > 0 ? trimmedToken : undefined;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    const parsedBase = new URL(this.apiBaseUrl);
    this.apiBaseOrigin = parsedBase.origin;
    this.apiBaseHost = parsedBase.hostname.toLowerCase();
    this.userAgent = options.userAgent ?? "gkd-personal-feed-pipeline/0.1.0";
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.logger = options.logger;

    if (options.dispatcher) {
      this.dispatcher = options.dispatcher;
      this.ownsDispatcher = false;
    } else {
      this.dispatcher = new Agent();
      this.ownsDispatcher = true;
    }
  }

  async close(): Promise<void> {
    if (this.ownsDispatcher) {
      await this.dispatcher.close();
    }
  }

  hasToken(): boolean {
    return this.token !== undefined;
  }

  getRateLimit(): GitHubRateLimitInfo | null {
    return this.rateLimit;
  }

  private isAllowedTokenTarget(url: string): boolean {
    if (!this.token) return false;
    try {
      const parsed = new URL(url);
      if (parsed.origin !== this.apiBaseOrigin) return false;
      // In default production mode, strictly restrict token to api.github.com
      if (this.apiBaseUrl === "https://api.github.com") {
        return parsed.hostname.toLowerCase() === "api.github.com";
      }
      return parsed.hostname.toLowerCase() === this.apiBaseHost;
    } catch {
      return false;
    }
  }

  private updateRateLimit(headers: Record<string, string | string[] | undefined>): void {
    const remainingRaw = getSingleHeader(headers, "x-ratelimit-remaining");
    const resetRaw = getSingleHeader(headers, "x-ratelimit-reset");
    if (remainingRaw === undefined && resetRaw === undefined) return;

    const remaining =
      remainingRaw !== undefined
        ? Number.parseInt(remainingRaw, 10)
        : (this.rateLimit?.remaining ?? 0);
    const resetAtEpochSec =
      resetRaw !== undefined
        ? Number.parseInt(resetRaw, 10)
        : (this.rateLimit?.resetAtEpochSec ?? 0);

    if (Number.isFinite(remaining) && Number.isFinite(resetAtEpochSec)) {
      this.rateLimit = { remaining, resetAtEpochSec };
    }
  }

  private async requestApi(
    pathAndQuery: string,
    extraHeaders: Record<string, string> = {},
    externalSignal?: AbortSignal
  ): Promise<{
    statusCode: number;
    headers: Record<string, string | string[] | undefined>;
    bodyText: string;
  }> {
    let currentUrl = `${this.apiBaseUrl}${pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`}`;

    for (let hop = 0; hop <= 2; hop += 1) {
      if (externalSignal?.aborted) {
        throwExternalAbort(externalSignal);
      }

      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": this.userAgent,
        "accept-encoding": "identity",
        ...extraHeaders
      };

      if (this.token && this.isAllowedTokenTarget(currentUrl)) {
        headers.authorization = `Bearer ${this.token}`;
      }

      const controller = new AbortController();
      const onExternalAbort = (): void => {
        controller.abort(externalSignal?.reason);
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          throwExternalAbort(externalSignal);
        }
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const cleanupController = (): void => {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      };

      let res: Awaited<ReturnType<typeof request>>;
      try {
        res = await request(currentUrl, {
          method: "GET",
          dispatcher: this.dispatcher,
          headers,
          signal: controller.signal,
          headersTimeout: this.timeoutMs,
          bodyTimeout: this.timeoutMs
        });
      } catch (err) {
        cleanupController();
        if (externalSignal?.aborted) {
          throwExternalAbort(externalSignal);
        }
        if (controller.signal.aborted) {
          throw new IsolatedError(
            ErrorCode.ERR_TIMEOUT,
            `GitHub API request timed out after ${this.timeoutMs}ms`,
            undefined,
            err
          );
        }
        throw new IsolatedError(
          ErrorCode.ERR_HTTP_STATUS,
          `GitHub API request failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          err
        );
      }

      const respHeaders = res.headers as Record<string, string | string[] | undefined>;
      this.updateRateLimit(respHeaders);

      if (REDIRECT_STATUSES.has(res.statusCode)) {
        res.body.destroy();
        cleanupController();
        const location = getSingleHeader(respHeaders, "location");
        if (!location || hop >= 2) {
          throw new IsolatedError(
            ErrorCode.ERR_HTTP_STATUS,
            `GitHub API redirect failed with status ${res.statusCode}`
          );
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      if (res.statusCode === 304) {
        res.body.destroy();
        cleanupController();
        return { statusCode: 304, headers: respHeaders, bodyText: "" };
      }

      let bodyText = "";
      const onBodyAbort = (): void => {
        res.body.destroy();
      };
      if (controller.signal.aborted) {
        res.body.destroy();
        cleanupController();
        if (externalSignal?.aborted) {
          throwExternalAbort(externalSignal);
        }
        throw new IsolatedError(
          ErrorCode.ERR_TIMEOUT,
          `GitHub API request timed out after ${this.timeoutMs}ms`
        );
      }
      controller.signal.addEventListener("abort", onBodyAbort, { once: true });
      try {
        bodyText = await res.body.text();
      } catch (err) {
        if (externalSignal?.aborted) {
          throwExternalAbort(externalSignal);
        }
        if (controller.signal.aborted) {
          throw new IsolatedError(
            ErrorCode.ERR_TIMEOUT,
            `GitHub API response body timed out after ${this.timeoutMs}ms`,
            undefined,
            err
          );
        }
        throw new IsolatedError(
          ErrorCode.ERR_HTTP_STATUS,
          `GitHub API response body failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          err
        );
      } finally {
        controller.signal.removeEventListener("abort", onBodyAbort);
        cleanupController();
      }

      if (res.statusCode === 403 || res.statusCode === 429) {
        this.logger?.warn(`GitHub API rate limit/forbidden HTTP ${res.statusCode}`, {
          remaining: this.rateLimit?.remaining
        });
        throw new IsolatedError(
          ErrorCode.ERR_RATE_LIMITED,
          `GitHub API rate limited (HTTP ${res.statusCode})`
        );
      }

      return { statusCode: res.statusCode, headers: respHeaders, bodyText };
    }

    throw new IsolatedError(ErrorCode.ERR_TOO_MANY_REDIRECTS, "GitHub API exceeded redirect limit");
  }

  async searchRepositories(params: {
    query: string;
    sort: "updated" | "stars";
    perPage: number;
    signal?: AbortSignal;
  }): Promise<GitHubSearchRepoItem[]> {
    const perPage = Math.max(1, Math.min(100, Math.floor(params.perPage)));
    const q = encodeURIComponent(params.query);
    const resp = await this.requestApi(
      `/search/repositories?q=${q}&sort=${params.sort}&order=desc&per_page=${perPage}`,
      {},
      params.signal
    );

    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub searchRepositories failed with HTTP ${resp.statusCode}`
      );
    }

    const context = "searchRepositories";
    const parsed = parseGitHubJson(resp.bodyText, context);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.items)) {
      failMalformedPayload(context, "expected object with array 'items'");
    }

    const results: GitHubSearchRepoItem[] = [];
    for (const rawItem of parsed.items) {
      if (!isPlainObject(rawItem)) {
        failMalformedPayload(context, "item in 'items' must be a JSON object");
      }
      if (typeof rawItem.full_name !== "string" || rawItem.full_name.trim().length === 0) {
        failMalformedPayload(context, "item in 'items' missing non-empty string 'full_name'");
      }
      const archived = readBooleanField(rawItem, "archived", context, false);
      const disabled = readBooleanField(rawItem, "disabled", context, false);
      const defaultBranch = readOptionalNonEmptyStringField(
        rawItem,
        "default_branch",
        context,
        "main"
      );
      const stars = readNonNegativeSafeIntField(rawItem, "stargazers_count", context);
      const size = readNonNegativeSafeIntField(rawItem, "size", context);
      const pushedAt = readOptionalIsoDateTimeField(rawItem, "pushed_at", context);
      results.push({
        fullName: rawItem.full_name,
        archived,
        disabled,
        defaultBranch,
        stars,
        size,
        ...(pushedAt !== undefined ? { pushedAt } : {})
      });
    }
    return results;
  }

  async getRepoMeta(
    repo: RepoSlug,
    etag?: string,
    signal?: AbortSignal
  ): Promise<GitHubRepoMetaResult> {
    const extraHeaders: Record<string, string> = {};
    if (etag) {
      extraHeaders["if-none-match"] = etag;
    }

    const resp = await this.requestApi(`/repos/${repo}`, extraHeaders, signal);
    const respEtag = getSingleHeader(resp.headers, "etag");

    if (resp.statusCode === 304) {
      return {
        notModified: true,
        ...(respEtag !== undefined ? { etag: respEtag } : etag !== undefined ? { etag } : {})
      };
    }

    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub getRepoMeta(${repo}) failed with HTTP ${resp.statusCode}`
      );
    }

    const context = `getRepoMeta(${repo})`;
    const data = parseGitHubJson(resp.bodyText, context);
    if (!isPlainObject(data)) {
      failMalformedPayload(context, "expected JSON object");
    }
    if (typeof data.full_name !== "string" || data.full_name.trim().length === 0) {
      failMalformedPayload(context, "missing non-empty string 'full_name'");
    }
    const archived = readBooleanField(data, "archived", context, true);
    const disabled = readBooleanField(data, "disabled", context, false);
    const defaultBranch = readOptionalNonEmptyStringField(data, "default_branch", context, "main");
    const stars = readNonNegativeSafeIntField(data, "stargazers_count", context);
    const size = readNonNegativeSafeIntField(data, "size", context);
    const pushedAt = readOptionalIsoDateTimeField(data, "pushed_at", context);

    return {
      notModified: false,
      meta: {
        fullName: data.full_name,
        archived,
        disabled,
        defaultBranch,
        stars,
        size,
        ...(pushedAt !== undefined ? { pushedAt } : {}),
        ...(respEtag !== undefined ? { etag: respEtag } : {})
      }
    };
  }

  async listContents(
    repo: RepoSlug,
    dirPath: string,
    signal?: AbortSignal
  ): Promise<GitHubContentItem[]> {
    const cleaned = dirPath.replace(/^\/+|\/+$/g, "");
    const encodedPath = cleaned
      .split("/")
      .filter((s) => s.length > 0)
      .map((s) => encodeURIComponent(s))
      .join("/");
    const endpoint =
      encodedPath.length > 0 ? `/repos/${repo}/contents/${encodedPath}` : `/repos/${repo}/contents`;

    const resp = await this.requestApi(endpoint, {}, signal);
    if (resp.statusCode === 404) {
      return [];
    }
    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub listContents(${repo}, ${dirPath}) failed with HTTP ${resp.statusCode}`
      );
    }

    const context = `listContents(${repo}, ${dirPath})`;
    const parsed = parseGitHubJson(resp.bodyText, context);
    if (!Array.isArray(parsed)) {
      if (isPlainObject(parsed) && parsed.type === "file" && typeof parsed.name === "string") {
        return [];
      }
      failMalformedPayload(context, "expected array of content entries");
    }

    const results: GitHubContentItem[] = [];
    for (const rawItem of parsed) {
      if (!isPlainObject(rawItem)) {
        failMalformedPayload(context, "content entry must be a JSON object");
      }
      const type = rawItem.type;
      if (type !== "file" && type !== "dir" && type !== "symlink" && type !== "submodule") {
        failMalformedPayload(context, `invalid content entry type '${String(type)}'`);
      }
      if (typeof rawItem.name !== "string" || typeof rawItem.path !== "string") {
        failMalformedPayload(context, "content entry missing string 'name' or 'path'");
      }
      const size = readNonNegativeSafeIntField(rawItem, "size", context);
      const downloadUrl = readOptionalNullableStringField(rawItem, "download_url", context) ?? null;
      results.push({
        name: rawItem.name,
        path: rawItem.path,
        type,
        size,
        downloadUrl
      });
    }
    return results;
  }

  async getLatestReleaseAssets(
    repo: RepoSlug,
    signal?: AbortSignal
  ): Promise<GitHubReleaseAsset[]> {
    const resp = await this.requestApi(`/repos/${repo}/releases/latest`, {}, signal);
    if (resp.statusCode === 404) {
      return [];
    }
    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub getLatestReleaseAssets(${repo}) failed with HTTP ${resp.statusCode}`
      );
    }

    const context = `getLatestReleaseAssets(${repo})`;
    const parsed = parseGitHubJson(resp.bodyText, context);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.assets)) {
      failMalformedPayload(context, "expected object with array 'assets'");
    }

    const results: GitHubReleaseAsset[] = [];
    for (const rawAsset of parsed.assets) {
      if (!isPlainObject(rawAsset)) {
        failMalformedPayload(context, "release asset entry must be a JSON object");
      }
      if (typeof rawAsset.name !== "string" || typeof rawAsset.browser_download_url !== "string") {
        failMalformedPayload(
          context,
          "release asset missing string 'name' or 'browser_download_url'"
        );
      }
      const size = readNonNegativeSafeIntField(rawAsset, "size", context);
      results.push({
        name: rawAsset.name,
        size,
        browserDownloadUrl: rawAsset.browser_download_url
      });
    }
    return results;
  }
}
