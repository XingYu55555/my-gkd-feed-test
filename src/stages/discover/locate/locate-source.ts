import {
  type DiscoverConfig,
  type DiscoverDeps,
  type DiscoverState,
  ErrorCode,
  IsolatedError,
  type LocateLevel,
  type Sha256Hex,
  type SourceId,
  type SourceKind,
  type SsrfHttpResponse,
  WarningCode
} from "../../../contracts/index.js";
import {
  extractNormalizedSubscription,
  type NormalizedSubscriptionSummary,
  sha256Hex
} from "../../../domain/index.js";
import type { CandidateSpec } from "../sources/collect-candidates.js";
import {
  canonicalizeHttpsUrl,
  ensureValidSubscriptionFileName,
  extractHttpStatusFromError,
  filterAllowedMirrors,
  getUrlDomainPriorityRank,
  isBudgetExhaustedError,
  isPriorStateTerminallyDead,
  isUrlBlacklisted,
  type SelfIdentityRef,
  scoreSubscriptionCandidatePath,
  throwIfAborted
} from "../utils.js";
import { probeFeedMeta } from "./feed-meta.js";

type DiscoverStateSourceEntry = DiscoverState["sources"][SourceId];

export interface RepoMetaSnapshot {
  readonly archived: boolean;
  readonly disabled: boolean;
  readonly defaultBranch: string;
  readonly stars: number;
  readonly pushedAt?: string;
}

export type LocateOutcome =
  | {
      readonly kind: "fetched";
      readonly candidate: CandidateSpec;
      readonly resolvedUrl: string;
      readonly mirrorUrls: string[];
      readonly locateLevel: LocateLevel;
      readonly defaultBranch?: string;
      readonly rawBytes: Uint8Array;
      readonly rawFileSha256: Sha256Hex;
      readonly normalized: NormalizedSubscriptionSummary;
      readonly repoMetaEtag?: string;
      readonly repoMeta?: RepoMetaSnapshot;
      readonly federation: {
        readonly hasFeedMeta: boolean;
        readonly nodeId?: string;
        readonly hop: number;
        readonly upstreams: string[];
        readonly cycleWarning: boolean;
      };
      readonly sourceKind: SourceKind;
      readonly warnings: string[];
      readonly rateLimitedFallback: boolean;
    }
  | {
      readonly kind: "skipped";
      readonly candidate: CandidateSpec;
      readonly disposition: "SKIPPED_SELF" | "SKIPPED_MAX_HOP";
      readonly sourceKind?: SourceKind;
      readonly reasonCode: string;
      readonly reasonDetail: string;
    }
  | {
      readonly kind: "failed";
      readonly candidate: CandidateSpec;
      readonly error: IsolatedError;
      readonly terminalDead: boolean;
      readonly budgetExhausted: boolean;
      readonly repoMetaEtag?: string;
      readonly repoMeta?: RepoMetaSnapshot;
      readonly warnings: string[];
      readonly rateLimitedFallback: boolean;
    };

const MD_OR_BARE_HTTPS_RE = /https:\/\/[^\s<>"'`)\]]+/gi;

function extractReadmeCandidateLinks(readmeText: string, config: DiscoverConfig): string[] {
  const seen = new Set<string>();
  const links: string[] = [];

  MD_OR_BARE_HTTPS_RE.lastIndex = 0;
  let m: RegExpExecArray | null = MD_OR_BARE_HTTPS_RE.exec(readmeText);
  while (m !== null) {
    const cleaned = m[0].replace(/[),.;\]}>'"]+$/, "");
    const canonical = canonicalizeHttpsUrl(cleaned);
    if (canonical) {
      try {
        const pathname = new URL(canonical).pathname.toLowerCase();
        if (
          (pathname.endsWith(".json5") || pathname.endsWith(".json")) &&
          !/\.version\.json5?$/.test(pathname) &&
          !isUrlBlacklisted(canonical, config) &&
          !seen.has(canonical)
        ) {
          seen.add(canonical);
          links.push(canonical);
        }
      } catch {
        // ignore invalid URL
      }
    }
    m = MD_OR_BARE_HTTPS_RE.exec(readmeText);
  }

  links.sort((a, b) => getUrlDomainPriorityRank(a) - getUrlDomainPriorityRank(b));
  return links.slice(0, 3);
}

function mergeUniqueMirrors(primaryUrl: string, lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>([primaryUrl]);
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const c = canonicalizeHttpsUrl(raw);
      if (c && !seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
  }
  return out;
}

function isTransientFallbackError(err: unknown): boolean {
  if (!(err instanceof IsolatedError)) {
    return true;
  }
  const status = extractHttpStatusFromError(err);
  if (status === 404 || status === 410) {
    return false;
  }
  if (
    err.code === ErrorCode.ERR_RATE_LIMITED ||
    err.code === ErrorCode.ERR_TIMEOUT ||
    err.code === ErrorCode.BUDGET_EXHAUSTED
  ) {
    return true;
  }
  if (
    err.code === ErrorCode.ERR_HTTP_STATUS &&
    (status === undefined || status >= 500 || status === 429 || status === 408)
  ) {
    return true;
  }
  return false;
}

export async function locateAndFetchSource(params: {
  readonly candidate: CandidateSpec;
  readonly prevSource: DiscoverStateSourceEntry | undefined;
  readonly config: DiscoverConfig;
  readonly deps: DiscoverDeps;
  readonly selfIdentity: SelfIdentityRef;
  readonly signal?: AbortSignal;
}): Promise<LocateOutcome> {
  const { candidate, prevSource, config, deps, selfIdentity, signal } = params;
  const warnings: string[] = [];
  let rateLimitedFallback = false;

  const checkAborted = (): void => {
    throwIfAborted(signal, `Probe aborted for ${candidate.sourceId}`, candidate.sourceId);
  };

  const priorTerminallyDead = isPriorStateTerminallyDead(
    prevSource,
    config.limits.maxConsecutiveFailures
  );

  let repoMeta: RepoMetaSnapshot | undefined = prevSource?.lastRepoMeta
    ? {
        archived: prevSource.lastRepoMeta.archived,
        disabled: prevSource.lastRepoMeta.disabled,
        defaultBranch: prevSource.lastRepoMeta.defaultBranch,
        stars: prevSource.lastRepoMeta.stars,
        ...(prevSource.lastRepoMeta.pushedAt ? { pushedAt: prevSource.lastRepoMeta.pushedAt } : {})
      }
    : undefined;
  let repoMetaEtag = priorTerminallyDead ? undefined : prevSource?.repoMetaEtag;
  let terminalHttp410Confirmed = false;

  const buildFetchedOutcome = (opts: {
    readonly resolvedUrl: string;
    readonly mirrorLists: readonly (readonly string[])[];
    readonly locateLevel: LocateLevel;
    readonly defaultBranch?: string;
    readonly rawBytes: Uint8Array;
    readonly rawFileSha256: Sha256Hex;
    readonly normalized: NormalizedSubscriptionSummary;
    readonly federation?: {
      readonly hasFeedMeta: boolean;
      readonly nodeId?: string;
      readonly hop: number;
      readonly upstreams: string[];
      readonly cycleWarning: boolean;
    };
    readonly sourceKind?: SourceKind;
  }): LocateOutcome => {
    // Never let a late 200 override an already-expired runBudgetMs / perSourceTimeoutMs abort
    checkAborted();
    return {
      kind: "fetched",
      candidate,
      resolvedUrl: opts.resolvedUrl,
      mirrorUrls: filterAllowedMirrors(
        mergeUniqueMirrors(opts.resolvedUrl, opts.mirrorLists),
        config,
        selfIdentity
      ),
      locateLevel: opts.locateLevel,
      ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
      rawBytes: opts.rawBytes,
      rawFileSha256: opts.rawFileSha256,
      normalized: opts.normalized,
      ...(repoMetaEtag ? { repoMetaEtag } : {}),
      ...(repoMeta ? { repoMeta } : {}),
      federation: opts.federation ?? {
        hasFeedMeta: false,
        hop: 0,
        upstreams: [],
        cycleWarning: false
      },
      sourceKind: opts.sourceKind ?? "original",
      warnings,
      rateLimitedFallback
    };
  };

  const buildFailedOutcome = (opts: {
    readonly error: IsolatedError;
    readonly terminalDead: boolean;
    readonly budgetExhausted: boolean;
  }): LocateOutcome => ({
    kind: "failed",
    candidate,
    error: opts.error,
    terminalDead: opts.terminalDead,
    budgetExhausted: opts.budgetExhausted,
    ...(repoMetaEtag ? { repoMetaEtag } : {}),
    ...(repoMeta ? { repoMeta } : {}),
    warnings,
    rateLimitedFallback
  });

  async function ssrfFetch(url: string, maxBytes: number): Promise<SsrfHttpResponse> {
    checkAborted();
    if (isUrlBlacklisted(url, config)) {
      throw new IsolatedError(
        ErrorCode.BLOCKED_BLACKLIST,
        `URL matched blacklist policy: ${url}`,
        candidate.sourceId
      );
    }
    const res = await deps.ssrfHttp.fetch(url, {
      maxBytes,
      ttfbTimeoutMs: config.limits.ttfbTimeoutMs,
      idleTimeoutMs: config.limits.idleTimeoutMs,
      totalTimeoutMs: config.limits.totalTimeoutMs,
      maxRedirects: config.limits.maxRedirects,
      blacklistUrlPrefixes: config.blacklist.urlPrefixes,
      blacklistRepos: config.blacklist.repos,
      ...(signal ? { signal } : {})
    });
    checkAborted();
    if (isUrlBlacklisted(res.finalUrl, config)) {
      throw new IsolatedError(
        ErrorCode.BLOCKED_BLACKLIST,
        `Final URL matched blacklist policy: ${res.finalUrl}`,
        candidate.sourceId
      );
    }
    return res;
  }

  async function fetchAndNormalizeSub(url: string): Promise<{
    readonly finalUrl: string;
    readonly rawBytes: Uint8Array;
    readonly rawFileSha256: Sha256Hex;
    readonly normalized: NormalizedSubscriptionSummary;
  }> {
    const res = await ssrfFetch(url, config.limits.maxSubscriptionBytes);
    if (res.status !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `Unexpected HTTP ${res.status} for ${url}`,
        candidate.sourceId
      );
    }
    const rawText = new TextDecoder("utf-8").decode(res.body);
    const normalized = extractNormalizedSubscription(rawText, config.limits.maxJsonDepth);
    const rawFileSha256 = sha256Hex(res.body);
    return {
      finalUrl: res.finalUrl,
      rawBytes: res.body,
      rawFileSha256,
      normalized
    };
  }

  async function fetchDirectUrlsWithMirrors(
    urlsToTry: readonly string[],
    locateLevel: LocateLevel,
    defaultBranch?: string
  ): Promise<LocateOutcome> {
    let lastErr: IsolatedError | null = null;
    let primaryErr: IsolatedError | null = null;
    let primaryGoneErr: IsolatedError | null = null;
    let mirrorTransientErr: IsolatedError | null = null;

    for (let i = 0; i < urlsToTry.length; i += 1) {
      checkAborted();
      const tryUrl = urlsToTry[i];
      if (!tryUrl) continue;
      try {
        const res = await fetchAndNormalizeSub(tryUrl);
        return buildFetchedOutcome({
          resolvedUrl: res.finalUrl,
          mirrorLists: [urlsToTry],
          locateLevel,
          ...(defaultBranch !== undefined ? { defaultBranch } : {}),
          rawBytes: res.rawBytes,
          rawFileSha256: res.rawFileSha256,
          normalized: res.normalized
        });
      } catch (err) {
        if (signal?.aborted || isBudgetExhaustedError(err)) {
          throw err;
        }
        if (err instanceof IsolatedError && err.code === ErrorCode.BLOCKED_BLACKLIST && i === 0) {
          throw err;
        }
        const isolatedErr =
          err instanceof IsolatedError
            ? err
            : new IsolatedError(
                ErrorCode.ERR_LOCATE_FAILED,
                err instanceof Error ? err.message : String(err),
                candidate.sourceId,
                err
              );
        lastErr = isolatedErr;
        if (i === 0) {
          primaryErr = isolatedErr;
          if (extractHttpStatusFromError(isolatedErr) === 410) {
            primaryGoneErr = isolatedErr;
          }
        } else if (mirrorTransientErr === null && isTransientFallbackError(isolatedErr)) {
          mirrorTransientErr = isolatedErr;
        }
      }
    }

    if (primaryGoneErr !== null && mirrorTransientErr === null) {
      terminalHttp410Confirmed = true;
      throw primaryGoneErr;
    }

    throw (
      mirrorTransientErr ??
      primaryErr ??
      lastErr ??
      new IsolatedError(ErrorCode.ERR_LOCATE_FAILED, `All URLs failed for ${candidate.sourceId}`)
    );
  }

  try {
    checkAborted();

    // 1. URL-mode (pinned type: "url" or seeds direct link) -> locateLevel = 0
    if (candidate.mode === "url") {
      const primaryUrl = candidate.primaryUrl;
      if (!primaryUrl) {
        throw new IsolatedError(
          ErrorCode.ERR_LOCATE_FAILED,
          `Missing primaryUrl for URL source ${candidate.sourceId}`,
          candidate.sourceId
        );
      }
      return await fetchDirectUrlsWithMirrors([primaryUrl, ...candidate.mirrorUrls], 0);
    }

    // 2. Repo-mode
    const repo = candidate.repo;
    if (!repo) {
      throw new IsolatedError(
        ErrorCode.ERR_LOCATE_FAILED,
        `Missing repo slug for ${candidate.sourceId}`,
        candidate.sourceId
      );
    }

    const isExplicitPinnedExact =
      candidate.tier === "pinned" &&
      candidate.explicitBranch !== undefined &&
      candidate.explicitArtifactPath !== undefined;

    if (!isExplicitPinnedExact) {
      const shouldSkipMetaForFreshSearch =
        candidate.defaultBranchFromSearch !== undefined &&
        !candidate.isCarryOver &&
        prevSource?.lastRepoMeta === undefined &&
        candidate.tier === "discover";

      if (shouldSkipMetaForFreshSearch) {
        repoMeta = {
          archived: false,
          disabled: false,
          defaultBranch: candidate.defaultBranchFromSearch ?? "main",
          stars: candidate.starsFromSearch ?? 0
        };
      } else {
        const rl = deps.githubApi.getRateLimit();
        if (!deps.githubApi.hasToken() && rl !== null && rl.remaining <= 5 && repoMeta) {
          warnings.push(WarningCode.REPO_ARCHIVE_CHECK_SKIPPED_NO_TOKEN);
        } else {
          try {
            checkAborted();
            const metaRes = await deps.githubApi.getRepoMeta(repo, repoMetaEtag, signal);
            if (metaRes.notModified) {
              if (metaRes.etag) repoMetaEtag = metaRes.etag;
              if (!repoMeta) {
                throw new IsolatedError(
                  ErrorCode.ERR_HTTP_STATUS,
                  `GitHub getRepoMeta(${repo}) returned 304 without cached metadata`,
                  candidate.sourceId
                );
              }
            } else {
              repoMeta = {
                archived: metaRes.meta.archived,
                disabled: metaRes.meta.disabled,
                defaultBranch: metaRes.meta.defaultBranch,
                stars: metaRes.meta.stars,
                ...(metaRes.meta.pushedAt ? { pushedAt: metaRes.meta.pushedAt } : {})
              };
              if (metaRes.meta.etag) repoMetaEtag = metaRes.meta.etag;
            }
          } catch (err) {
            if (err instanceof IsolatedError && err.code === ErrorCode.ERR_RATE_LIMITED) {
              if (repoMeta) {
                rateLimitedFallback = true;
                warnings.push(`GITHUB_REPO_META_RATE_LIMITED:${repo}`);
              } else if (candidate.defaultBranchFromSearch) {
                rateLimitedFallback = true;
                warnings.push(`GITHUB_REPO_META_RATE_LIMITED:${repo}`);
                repoMeta = {
                  archived: false,
                  disabled: false,
                  defaultBranch: candidate.defaultBranchFromSearch,
                  stars: candidate.starsFromSearch ?? 0
                };
              } else {
                throw err;
              }
            } else {
              if (extractHttpStatusFromError(err) === 410) {
                terminalHttp410Confirmed = true;
              }
              throw err;
            }
          }
        }
      }

      if (repoMeta?.archived) {
        throw new IsolatedError(
          ErrorCode.ERR_REPO_ARCHIVED,
          `Repository ${repo} is archived`,
          candidate.sourceId
        );
      }
      if (repoMeta?.disabled) {
        throw new IsolatedError(
          ErrorCode.ERR_REPO_DISABLED,
          `Repository ${repo} is disabled`,
          candidate.sourceId
        );
      }
    }

    const defaultBranch =
      candidate.explicitBranch ??
      repoMeta?.defaultBranch ??
      candidate.defaultBranchFromSearch ??
      "main";

    // Explicit pinned artifactPath -> direct fetch + mirrors
    if (candidate.tier === "pinned" && candidate.explicitArtifactPath) {
      const explicitUrl = `https://raw.githubusercontent.com/${repo}/${defaultBranch}/${candidate.explicitArtifactPath}`;
      return await fetchDirectUrlsWithMirrors(
        [explicitUrl, ...candidate.mirrorUrls],
        1,
        defaultBranch
      );
    }

    // Level 1: feed.meta.json first, then standard dist/gkd.json5
    const metaProbe = await probeFeedMeta({
      repo,
      branch: defaultBranch,
      config,
      fetchFn: async (u, maxB) => {
        const r = await ssrfFetch(u, maxB);
        if (r.status !== 200) {
          throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP ${r.status} for ${u}`);
        }
        return r.body;
      },
      selfIdentity
    });

    if (metaProbe.status === "skipped_self") {
      return {
        kind: "skipped",
        candidate,
        disposition: "SKIPPED_SELF",
        sourceKind: metaProbe.meta.kind,
        reasonCode: "SKIPPED_SELF",
        reasonDetail: "feed.meta.json matches self identity"
      };
    }
    if (metaProbe.status === "skipped_max_hop") {
      return {
        kind: "skipped",
        candidate,
        disposition: "SKIPPED_MAX_HOP",
        sourceKind: metaProbe.meta.kind,
        reasonCode: "SKIPPED_MAX_HOP",
        reasonDetail: `Aggregator hop ${metaProbe.meta.hop} exceeds maxAggregatorHop ${config.limits.maxAggregatorHop}`
      };
    }

    if (metaProbe.status === "ok") {
      try {
        const res = await fetchAndNormalizeSub(metaProbe.targetUrl);
        return buildFetchedOutcome({
          resolvedUrl: res.finalUrl,
          mirrorLists: [candidate.mirrorUrls],
          locateLevel: 1,
          defaultBranch,
          rawBytes: res.rawBytes,
          rawFileSha256: res.rawFileSha256,
          normalized: res.normalized,
          federation: {
            hasFeedMeta: true,
            nodeId: metaProbe.meta.nodeId,
            hop: metaProbe.meta.hop,
            upstreams: metaProbe.meta.upstreams ?? [],
            cycleWarning: metaProbe.cycleWarning
          },
          sourceKind: metaProbe.meta.kind
        });
      } catch (err) {
        if (extractHttpStatusFromError(err) === 410) {
          terminalHttp410Confirmed = true;
        }
        throw err;
      }
    }

    // feed.meta.json was 404 -> probe standard dist/gkd.json5
    const stdTemplateUrl = `https://raw.githubusercontent.com/${repo}/${defaultBranch}/dist/gkd.json5`;
    try {
      const res = await fetchAndNormalizeSub(stdTemplateUrl);
      return buildFetchedOutcome({
        resolvedUrl: res.finalUrl,
        mirrorLists: [candidate.mirrorUrls],
        locateLevel: 1,
        defaultBranch,
        rawBytes: res.rawBytes,
        rawFileSha256: res.rawFileSha256,
        normalized: res.normalized
      });
    } catch (err) {
      if (signal?.aborted || isBudgetExhaustedError(err)) {
        throw err;
      }
      if (
        err instanceof IsolatedError &&
        (err.code === ErrorCode.ERR_MAX_DEPTH_EXCEEDED ||
          err.code === ErrorCode.ERR_INVALID_JSON5 ||
          err.code === ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA ||
          err.code === ErrorCode.ERR_ZERO_RULES ||
          err.code === ErrorCode.ERR_SIZE_LIMIT ||
          err.code === ErrorCode.ERR_SSRF_BLOCKED ||
          err.code === ErrorCode.BLOCKED_BLACKLIST)
      ) {
        throw err;
      }
    }

    // Level 2: Contents API (dist/ then root)
    const tryLevel2List = async (
      dirPath: string,
      inDistDir: boolean
    ): Promise<LocateOutcome | null> => {
      checkAborted();
      const list: Array<{ url: string; score: number; name: string }> = [];
      try {
        const items = await deps.githubApi.listContents(repo, dirPath, signal);
        for (const item of items) {
          if (
            item.type === "file" &&
            item.size > 0 &&
            item.size <= config.limits.maxSubscriptionBytes &&
            ensureValidSubscriptionFileName(item.name)
          ) {
            const url =
              item.downloadUrl ??
              `https://raw.githubusercontent.com/${repo}/${defaultBranch}/${item.path}`;
            list.push({
              url,
              score: scoreSubscriptionCandidatePath(item.name, inDistDir),
              name: item.name
            });
          }
        }
      } catch (err) {
        if (signal?.aborted || isBudgetExhaustedError(err)) {
          throw err;
        }
        if (err instanceof IsolatedError && err.code === ErrorCode.ERR_RATE_LIMITED) {
          rateLimitedFallback = true;
          warnings.push(`GITHUB_CONTENTS_RATE_LIMITED:${repo}`);
        }
        return null;
      }

      list.sort((a, b) =>
        a.score !== b.score ? a.score - b.score : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      );

      for (const cand of list.slice(0, 2)) {
        checkAborted();
        if (isUrlBlacklisted(cand.url, config)) continue;
        try {
          const res = await fetchAndNormalizeSub(cand.url);
          return buildFetchedOutcome({
            resolvedUrl: res.finalUrl,
            mirrorLists: [candidate.mirrorUrls],
            locateLevel: 2,
            defaultBranch,
            rawBytes: res.rawBytes,
            rawFileSha256: res.rawFileSha256,
            normalized: res.normalized
          });
        } catch (candErr) {
          if (signal?.aborted || isBudgetExhaustedError(candErr)) {
            throw candErr;
          }
        }
      }
      return null;
    };

    const distOutcome = await tryLevel2List("dist", true);
    if (distOutcome) return distOutcome;

    const rootOutcome = await tryLevel2List("", false);
    if (rootOutcome) return rootOutcome;

    // Level 3: GitHub Releases latest assets + gh-pages / dist branches
    checkAborted();
    const releaseCandidates: Array<{ url: string; score: number; name: string }> = [];
    try {
      const assets = await deps.githubApi.getLatestReleaseAssets(repo, signal);
      for (const asset of assets) {
        if (
          asset.size > 0 &&
          asset.size <= config.limits.maxSubscriptionBytes &&
          ensureValidSubscriptionFileName(asset.name) &&
          !isUrlBlacklisted(asset.browserDownloadUrl, config)
        ) {
          releaseCandidates.push({
            url: asset.browserDownloadUrl,
            score: scoreSubscriptionCandidatePath(asset.name, true),
            name: asset.name
          });
        }
      }
    } catch (err) {
      if (signal?.aborted || isBudgetExhaustedError(err)) {
        throw err;
      }
      if (err instanceof IsolatedError && err.code === ErrorCode.ERR_RATE_LIMITED) {
        rateLimitedFallback = true;
        warnings.push(`GITHUB_RELEASES_RATE_LIMITED:${repo}`);
      }
    }

    releaseCandidates.sort((a, b) =>
      a.score !== b.score ? a.score - b.score : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );

    const level3Urls = [
      ...releaseCandidates.slice(0, 2).map((c) => c.url),
      `https://raw.githubusercontent.com/${repo}/gh-pages/gkd.json5`,
      `https://raw.githubusercontent.com/${repo}/gh-pages/dist/gkd.json5`,
      `https://raw.githubusercontent.com/${repo}/dist/gkd.json5`
    ];

    for (const url of level3Urls) {
      checkAborted();
      if (isUrlBlacklisted(url, config)) continue;
      try {
        const res = await fetchAndNormalizeSub(url);
        return buildFetchedOutcome({
          resolvedUrl: res.finalUrl,
          mirrorLists: [candidate.mirrorUrls],
          locateLevel: 3,
          defaultBranch,
          rawBytes: res.rawBytes,
          rawFileSha256: res.rawFileSha256,
          normalized: res.normalized
        });
      } catch (l3Err) {
        if (signal?.aborted || isBudgetExhaustedError(l3Err)) {
          throw l3Err;
        }
      }
    }

    // Level 4: README.md / readme.md link extraction
    checkAborted();
    let readmeText: string | null = null;
    for (const readmeName of ["README.md", "readme.md"]) {
      checkAborted();
      const readmeUrl = `https://raw.githubusercontent.com/${repo}/${defaultBranch}/${readmeName}`;
      try {
        const res = await ssrfFetch(readmeUrl, config.limits.maxDocBytes);
        if (res.status === 200) {
          readmeText = new TextDecoder("utf-8").decode(res.body);
          break;
        }
      } catch (rmErr) {
        if (signal?.aborted || isBudgetExhaustedError(rmErr)) {
          throw rmErr;
        }
      }
    }

    if (readmeText !== null) {
      const topLinks = extractReadmeCandidateLinks(readmeText, config);
      let winner: {
        readonly finalUrl: string;
        readonly rawBytes: Uint8Array;
        readonly rawFileSha256: Sha256Hex;
        readonly normalized: NormalizedSubscriptionSummary;
      } | null = null;
      const identicalMirrors: string[] = [];

      for (const link of topLinks) {
        checkAborted();
        try {
          const res = await fetchAndNormalizeSub(link);
          if (!winner) {
            winner = res;
          } else if (res.rawFileSha256 === winner.rawFileSha256) {
            identicalMirrors.push(res.finalUrl);
          }
        } catch (linkErr) {
          if (signal?.aborted || isBudgetExhaustedError(linkErr)) {
            throw linkErr;
          }
        }
      }

      if (winner) {
        return buildFetchedOutcome({
          resolvedUrl: winner.finalUrl,
          mirrorLists: [identicalMirrors, candidate.mirrorUrls],
          locateLevel: 4,
          defaultBranch,
          rawBytes: winner.rawBytes,
          rawFileSha256: winner.rawFileSha256,
          normalized: winner.normalized
        });
      }
    }

    throw new IsolatedError(
      ErrorCode.ERR_LOCATE_FAILED,
      `Exhausted Levels 1-4 without finding a valid GKD subscription in ${repo}`,
      candidate.sourceId
    );
  } catch (err) {
    const isPolicyOrTerminal =
      err instanceof IsolatedError &&
      (err.code === ErrorCode.BLOCKED_BLACKLIST ||
        err.code === ErrorCode.ERR_REPO_ARCHIVED ||
        err.code === ErrorCode.ERR_REPO_DISABLED ||
        err.code === ErrorCode.ERR_INVALID_FEED_META ||
        (terminalHttp410Confirmed && extractHttpStatusFromError(err) === 410));

    const abortReason = signal?.aborted ? signal.reason : undefined;
    const isBudgetAbort =
      !isPolicyOrTerminal && (isBudgetExhaustedError(err) || isBudgetExhaustedError(abortReason));

    if (isBudgetAbort) {
      const budgetError =
        err instanceof IsolatedError && err.code === ErrorCode.BUDGET_EXHAUSTED
          ? err
          : abortReason instanceof IsolatedError && abortReason.code === ErrorCode.BUDGET_EXHAUSTED
            ? abortReason
            : new IsolatedError(
                ErrorCode.BUDGET_EXHAUSTED,
                err instanceof Error
                  ? err.message
                  : `Discover runBudgetMs exhausted for ${candidate.sourceId}`,
                candidate.sourceId,
                err
              );
      if (!warnings.includes("DISCOVER_BUDGET_EXHAUSTED")) {
        warnings.push("DISCOVER_BUDGET_EXHAUSTED");
      }
      return buildFailedOutcome({
        error: budgetError,
        terminalDead: false,
        budgetExhausted: true
      });
    }

    const isolated =
      err instanceof IsolatedError
        ? err
        : abortReason instanceof IsolatedError
          ? abortReason
          : signal?.aborted
            ? new IsolatedError(
                ErrorCode.ERR_TIMEOUT,
                err instanceof Error ? err.message : `Probe timed out for ${candidate.sourceId}`,
                candidate.sourceId,
                err
              )
            : new IsolatedError(
                ErrorCode.ERR_LOCATE_FAILED,
                err instanceof Error ? err.message : String(err),
                candidate.sourceId,
                err
              );

    const status = extractHttpStatusFromError(isolated);
    const terminalDead =
      isolated.code === ErrorCode.ERR_REPO_ARCHIVED ||
      isolated.code === ErrorCode.ERR_REPO_DISABLED ||
      (terminalHttp410Confirmed && status === 410);

    return buildFailedOutcome({
      error: isolated,
      terminalDead,
      budgetExhausted: false
    });
  }
}
