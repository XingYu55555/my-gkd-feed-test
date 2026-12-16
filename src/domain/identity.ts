import { createHash } from "node:crypto";
import {
  type DiscoverConfig,
  type EnvPort,
  type ErrorCode,
  type GitIdentityPort,
  IsolatedError,
  type SubscribeConfig
} from "../contracts/index.js";

const REPO_SLUG_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

export type NodeIdentityStatus = "resolved" | "offline" | "unresolved";

export interface ResolvedNodeIdentity {
  readonly resolvedRepo: string;
  readonly isOfflineIdentity: boolean;
  readonly identityStatus: NodeIdentityStatus;
  readonly unresolvedErrorCode?: ErrorCode;
  readonly unresolvedErrorMessage?: string;
  readonly resolvedBranch: string;
  readonly resolvedNodeId: string;
  readonly subscriptionId: number;
}

export function isPlaceholderRepo(repo: string): boolean {
  const lower = repo.trim().toLowerCase();
  return (
    lower === "" ||
    lower.startsWith("example-owner/") ||
    lower.startsWith("example-user/") ||
    lower === "local/gkd-feed"
  );
}

export function parseGitHubSlugFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const httpsMatch =
    /^https?:\/\/(?:[^@]+@)?github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed
    );
  if (httpsMatch?.[1]) {
    return httpsMatch[1].toLowerCase();
  }
  const sshMatch =
    /^(?:ssh:\/\/)?git@github\.com[:/]([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch?.[1]) {
    return sshMatch[1].toLowerCase();
  }
  return null;
}

export function deriveDeterministicSubscriptionId(seed: string): number {
  const digest = createHash("sha256").update(seed.toLowerCase(), "utf8").digest();
  const u32 = digest.readUInt32BE(0);
  return 100_000_000 + (u32 % 1_900_000_000);
}

export async function resolveNodeIdentity(params: {
  readonly sourcesConfig?: DiscoverConfig | null;
  readonly subscribeConfig?: SubscribeConfig | null;
  readonly env: EnvPort;
  readonly gitIdentity: GitIdentityPort;
  readonly workspaceKey?: string;
  readonly signal?: AbortSignal;
}): Promise<ResolvedNodeIdentity> {
  const selfRepoRaw = params.sourcesConfig?.self.repo ?? "";
  let resolvedRepo: string | null = null;
  let isOfflineIdentity = false;
  let identityStatus: NodeIdentityStatus = "resolved";
  let unresolvedErrorCode: ErrorCode | undefined;
  let unresolvedErrorMessage: string | undefined;

  if (!isPlaceholderRepo(selfRepoRaw) && REPO_SLUG_RE.test(selfRepoRaw.trim().toLowerCase())) {
    resolvedRepo = selfRepoRaw.trim().toLowerCase();
  }

  if (resolvedRepo === null) {
    const envRepo = params.env.get("GITHUB_REPOSITORY")?.trim().toLowerCase() ?? "";
    if (!isPlaceholderRepo(envRepo) && REPO_SLUG_RE.test(envRepo)) {
      resolvedRepo = envRepo;
    }
  }

  if (resolvedRepo === null) {
    if (params.signal?.aborted) {
      identityStatus = "unresolved";
      const reason = params.signal.reason;
      if (reason instanceof IsolatedError) {
        unresolvedErrorCode = reason.code;
        unresolvedErrorMessage = reason.message;
      } else if (reason instanceof Error) {
        unresolvedErrorMessage = reason.message;
      }
    } else {
      try {
        const remoteUrl = await params.gitIdentity.getOriginRemoteUrl(params.signal);
        if (remoteUrl) {
          const slug = parseGitHubSlugFromRemoteUrl(remoteUrl);
          if (slug && !isPlaceholderRepo(slug)) {
            resolvedRepo = slug;
          } else if (params.signal?.aborted) {
            identityStatus = "unresolved";
            const reason = params.signal.reason;
            if (reason instanceof IsolatedError) {
              unresolvedErrorCode = reason.code;
              unresolvedErrorMessage = reason.message;
            } else if (reason instanceof Error) {
              unresolvedErrorMessage = reason.message;
            }
          }
        } else if (params.signal?.aborted) {
          identityStatus = "unresolved";
          const reason = params.signal.reason;
          if (reason instanceof IsolatedError) {
            unresolvedErrorCode = reason.code;
            unresolvedErrorMessage = reason.message;
          } else if (reason instanceof Error) {
            unresolvedErrorMessage = reason.message;
          }
        }
      } catch (err) {
        identityStatus = "unresolved";
        if (err instanceof IsolatedError) {
          unresolvedErrorCode = err.code;
          unresolvedErrorMessage = err.message;
        } else if (err instanceof Error) {
          unresolvedErrorMessage = err.message;
        }
      }
    }
  }

  if (resolvedRepo === null) {
    resolvedRepo = "local/gkd-feed";
    if (identityStatus !== "unresolved") {
      identityStatus = "offline";
      isOfflineIdentity = true;
    }
  }

  let resolvedBranch = params.subscribeConfig?.distribution.branch?.trim() ?? "";
  if (resolvedBranch.length === 0) {
    resolvedBranch = params.env.get("GITHUB_REF_NAME")?.trim() ?? "";
  }
  if (resolvedBranch.length === 0 && !params.signal?.aborted) {
    try {
      const gitBranch = (await params.gitIdentity.getCurrentBranch(params.signal))?.trim() ?? "";
      if (gitBranch.length > 0 && gitBranch !== "HEAD") {
        resolvedBranch = gitBranch;
      }
    } catch {
      // Branch lookup abort/timeout falls back to default branch without invalidating repo identity
    }
  }
  if (resolvedBranch.length === 0) {
    resolvedBranch = "main";
  }

  const selfNodeId = params.sourcesConfig?.self.nodeId?.trim() ?? "";
  let resolvedNodeId: string;
  if (selfNodeId.length > 0) {
    resolvedNodeId = selfNodeId;
  } else if (identityStatus === "resolved") {
    resolvedNodeId = `gh:${resolvedRepo}`;
  } else {
    const keyHash = createHash("sha256")
      .update(params.workspaceKey ?? "local-workspace", "utf8")
      .digest("hex")
      .slice(0, 12);
    resolvedNodeId = `local:${keyHash}`;
  }

  const explicitSubId = params.subscribeConfig?.subscription.id;
  const seed = identityStatus === "resolved" ? resolvedRepo : resolvedNodeId;
  const subscriptionId =
    explicitSubId !== undefined ? explicitSubId : deriveDeterministicSubscriptionId(seed);

  return {
    resolvedRepo,
    isOfflineIdentity,
    identityStatus,
    ...(unresolvedErrorCode !== undefined ? { unresolvedErrorCode } : {}),
    ...(unresolvedErrorMessage !== undefined ? { unresolvedErrorMessage } : {}),
    resolvedBranch,
    resolvedNodeId,
    subscriptionId
  };
}
