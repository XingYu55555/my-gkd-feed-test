import {
  type CandidatesReport,
  type DiscoverDeps,
  type DiscoverState,
  ErrorCode,
  ExitCode,
  FatalError,
  IsolatedError,
  type SourceId,
  type VerifiedSourcesOutput
} from "../../contracts/index.js";
import { resolveNodeIdentity } from "../../domain/index.js";
import { type LocateOutcome, locateAndFetchSource } from "./locate/locate-source.js";
import { type CandidateSpec, collectCandidates } from "./sources/collect-candidates.js";
import { isSelfIdentityUnresolved, mapWithConcurrency } from "./utils.js";
import { verifyAndRankOutcomes } from "./verify/verify-and-rank.js";

export const MAX_DISCOVER_TIMEOUT_MS = 2_147_483_647;

function assertValidDiscoverTimeoutOption(value: number | undefined, optionName: string): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_DISCOVER_TIMEOUT_MS) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Invalid ${optionName} value (${String(value)}): expected integer in [1, ${MAX_DISCOVER_TIMEOUT_MS}]`
    );
  }
}

export type DiscoverProgressEvent =
  | {
      readonly phase: "candidates_collected";
      readonly totalCandidates: number;
      readonly effectiveConcurrency: number;
    }
  | {
      readonly phase: "source_probed";
      readonly completed: number;
      readonly total: number;
      readonly sourceId: SourceId;
      readonly outcomeKind: LocateOutcome["kind"];
      readonly budgetExhausted: boolean;
      readonly elapsedMs: number;
    }
  | {
      readonly phase: "completed";
      readonly totalProbed: number;
      readonly verifiedCount: number;
      readonly degradedCachedCount: number;
      readonly deadCount: number;
      readonly elapsedMs: number;
    };

export interface RunDiscoverOptions {
  /** Optional total wall-clock budget (ms) for the discover run. Budget exhaustion never marks sources DEAD. */
  readonly runBudgetMs?: number;
  /** Optional per-source probe timeout (ms). Counts as ERR_TIMEOUT and increments consecutiveFailures. */
  readonly perSourceTimeoutMs?: number;
  /** Optional progress callback (must never write to stdout when CLI --json is enabled). */
  readonly onProgress?: (event: DiscoverProgressEvent) => void;
}

export interface RunDiscoverResult {
  readonly output: VerifiedSourcesOutput;
  readonly candidates: CandidatesReport;
  readonly state: DiscoverState;
}

async function raceWithAbort<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
  fallback: T
): Promise<T> {
  if (signal.aborted) {
    return fallback;
  }
  const task = Promise.resolve().then(fn);
  task.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function buildBudgetExhaustedOutcome(params: {
  readonly candidate: CandidateSpec;
  readonly prevSource: DiscoverState["sources"][SourceId] | undefined;
  readonly message: string;
}): LocateOutcome {
  const { candidate, prevSource, message } = params;
  return {
    kind: "failed",
    candidate,
    error: new IsolatedError(ErrorCode.BUDGET_EXHAUSTED, message, candidate.sourceId),
    terminalDead: false,
    budgetExhausted: true,
    ...(prevSource?.repoMetaEtag ? { repoMetaEtag: prevSource.repoMetaEtag } : {}),
    ...(prevSource?.lastRepoMeta
      ? {
          repoMeta: {
            archived: prevSource.lastRepoMeta.archived,
            disabled: prevSource.lastRepoMeta.disabled,
            defaultBranch: prevSource.lastRepoMeta.defaultBranch,
            stars: prevSource.lastRepoMeta.stars,
            ...(prevSource.lastRepoMeta.pushedAt
              ? { pushedAt: prevSource.lastRepoMeta.pushedAt }
              : {})
          }
        }
      : {}),
    warnings: ["DISCOVER_BUDGET_EXHAUSTED"],
    rateLimitedFallback: false
  };
}

export async function runDiscover(
  deps: DiscoverDeps,
  options: RunDiscoverOptions = {}
): Promise<RunDiscoverResult> {
  assertValidDiscoverTimeoutOption(options.runBudgetMs, "runBudgetMs");
  assertValidDiscoverTimeoutOption(options.perSourceTimeoutMs, "perSourceTimeoutMs");

  const runStartWallMs = Date.now();
  const runDeadlineWallMs =
    options.runBudgetMs !== undefined ? runStartWallMs + options.runBudgetMs : undefined;

  const runAbortController = new AbortController();
  let runBudgetTimer: ReturnType<typeof setTimeout> | undefined;
  if (runDeadlineWallMs !== undefined) {
    const remainingBudgetMs = Math.max(0, runDeadlineWallMs - Date.now());
    if (remainingBudgetMs === 0) {
      runAbortController.abort(
        new IsolatedError(
          ErrorCode.BUDGET_EXHAUSTED,
          `Discover runBudgetMs (${options.runBudgetMs}ms) exhausted`
        )
      );
    } else {
      runBudgetTimer = setTimeout(() => {
        runAbortController.abort(
          new IsolatedError(
            ErrorCode.BUDGET_EXHAUSTED,
            `Discover runBudgetMs (${options.runBudgetMs}ms) exhausted`
          )
        );
      }, remainingBudgetMs);
    }
  }

  try {
    const config = await deps.stateStore.loadConfig();
    const prevState = await deps.stateStore.loadState();
    const prevVerifiedSources = await deps.stateStore.loadVerifiedSourcesIfPresent();
    const nowDate = deps.clock.now();
    const nowIso = deps.clock.nowIso();

    const state: DiscoverState = prevState
      ? structuredClone(prevState)
      : {
          schemaVersion: 1,
          lastVerifiedSourceIds: [],
          seedCache: {},
          sources: {}
        };

    const ORIGIN_ABORTED = Symbol("origin_aborted");
    const boundedGitIdentity =
      runDeadlineWallMs !== undefined
        ? {
            getOriginRemoteUrl: async (signal?: AbortSignal): Promise<string | null> => {
              const effectiveSignal = signal ?? runAbortController.signal;
              const raced = await raceWithAbort<string | null | typeof ORIGIN_ABORTED>(
                () => deps.gitIdentity.getOriginRemoteUrl(effectiveSignal),
                effectiveSignal,
                ORIGIN_ABORTED
              );
              if (raced === ORIGIN_ABORTED) {
                throw effectiveSignal.reason instanceof Error
                  ? effectiveSignal.reason
                  : new IsolatedError(
                      ErrorCode.BUDGET_EXHAUSTED,
                      `Discover runBudgetMs (${options.runBudgetMs}ms) exhausted during git origin lookup`
                    );
              }
              return raced;
            },
            getCurrentBranch: (signal?: AbortSignal) => {
              const effectiveSignal = signal ?? runAbortController.signal;
              return raceWithAbort(
                () => deps.gitIdentity.getCurrentBranch(effectiveSignal),
                effectiveSignal,
                null
              );
            }
          }
        : deps.gitIdentity;

    const selfIdentity = await resolveNodeIdentity({
      sourcesConfig: config,
      env: deps.env,
      gitIdentity: boundedGitIdentity,
      ...(runDeadlineWallMs !== undefined ? { signal: runAbortController.signal } : {})
    });

    const collected = await collectCandidates({
      config,
      state,
      prevState,
      deps,
      selfIdentity,
      nowIso,
      ...(runDeadlineWallMs !== undefined ? { deadlineWallMs: runDeadlineWallMs } : {}),
      signal: runAbortController.signal
    });

    const totalCandidates = collected.candidates.length;
    options.onProgress?.({
      phase: "candidates_collected",
      totalCandidates,
      effectiveConcurrency: collected.effectiveConcurrency
    });

    let completedCount = 0;

    const settled = await mapWithConcurrency(
      collected.candidates,
      collected.effectiveConcurrency,
      async (candidate): Promise<LocateOutcome> => {
        const prevSource = state.sources[candidate.sourceId];
        const probeStartWallMs = Date.now();
        const remainingRunMs =
          runDeadlineWallMs !== undefined ? runDeadlineWallMs - probeStartWallMs : undefined;

        let outcome: LocateOutcome;
        if (
          runAbortController.signal.aborted ||
          (remainingRunMs !== undefined && remainingRunMs <= 0)
        ) {
          outcome = buildBudgetExhaustedOutcome({
            candidate,
            prevSource,
            message: `Discover runBudgetMs (${options.runBudgetMs}ms) exhausted before probing ${candidate.sourceId}`
          });
        } else {
          const sourceAbortController = new AbortController();
          const onRunAbort = (): void => {
            sourceAbortController.abort(runAbortController.signal.reason);
          };
          if (runAbortController.signal.aborted) {
            onRunAbort();
          } else {
            runAbortController.signal.addEventListener("abort", onRunAbort, { once: true });
          }

          let sourceTimer: ReturnType<typeof setTimeout> | undefined;
          if (options.perSourceTimeoutMs !== undefined && options.perSourceTimeoutMs > 0) {
            const perSourceTimeoutMs = options.perSourceTimeoutMs;
            sourceTimer = setTimeout(() => {
              if (
                runAbortController.signal.aborted ||
                (runDeadlineWallMs !== undefined && Date.now() >= runDeadlineWallMs)
              ) {
                sourceAbortController.abort(
                  runAbortController.signal.reason ??
                    new IsolatedError(
                      ErrorCode.BUDGET_EXHAUSTED,
                      `Discover runBudgetMs (${options.runBudgetMs}ms) exhausted`,
                      candidate.sourceId
                    )
                );
                return;
              }
              sourceAbortController.abort(
                new IsolatedError(
                  ErrorCode.ERR_TIMEOUT,
                  `Per-source probe timeout (${perSourceTimeoutMs}ms) exceeded for ${candidate.sourceId}`,
                  candidate.sourceId
                )
              );
            }, perSourceTimeoutMs);
          }

          try {
            // Await full cancellation settlement before releasing the concurrency slot
            outcome = await locateAndFetchSource({
              candidate,
              prevSource,
              config,
              deps,
              selfIdentity,
              signal: sourceAbortController.signal
            });
          } finally {
            if (sourceTimer !== undefined) {
              clearTimeout(sourceTimer);
            }
            runAbortController.signal.removeEventListener("abort", onRunAbort);
          }
        }

        completedCount += 1;
        options.onProgress?.({
          phase: "source_probed",
          completed: completedCount,
          total: totalCandidates,
          sourceId: candidate.sourceId,
          outcomeKind: outcome.kind,
          budgetExhausted:
            outcome.kind === "failed" &&
            (outcome.budgetExhausted || outcome.error.code === ErrorCode.BUDGET_EXHAUSTED),
          elapsedMs: Math.max(0, Date.now() - probeStartWallMs)
        });

        return outcome;
      }
    );

    const outcomes: LocateOutcome[] = [];
    for (let i = 0; i < settled.length; i += 1) {
      const res = settled[i];
      const candidate = collected.candidates[i];
      if (!res || !candidate) continue;
      if (res.status === "fulfilled") {
        outcomes.push(res.value);
      } else {
        throw res.reason;
      }
    }

    const runBudgetExhausted =
      runDeadlineWallMs !== undefined &&
      (runAbortController.signal.aborted || Date.now() >= runDeadlineWallMs);
    const initialWarnings = [...collected.warnings];
    if (runBudgetExhausted && !initialWarnings.includes("DISCOVER_BUDGET_EXHAUSTED")) {
      initialWarnings.push("DISCOVER_BUDGET_EXHAUSTED");
    }
    if (
      isSelfIdentityUnresolved(selfIdentity) &&
      !initialWarnings.includes("SELF_IDENTITY_UNRESOLVED")
    ) {
      initialWarnings.push("SELF_IDENTITY_UNRESOLVED");
    }

    const result = await verifyAndRankOutcomes({
      outcomes,
      preSkippedItems: collected.preSkippedItems,
      config,
      selfIdentity,
      state,
      prevState,
      prevVerifiedSources,
      deps,
      nowIso,
      nowMs: nowDate.getTime(),
      initialPartialRun:
        collected.partialRun || runBudgetExhausted || isSelfIdentityUnresolved(selfIdentity),
      runBudgetExhausted,
      initialWarnings
    });

    options.onProgress?.({
      phase: "completed",
      totalProbed: result.output.stats.totalProbed,
      verifiedCount: result.output.stats.verifiedCount,
      degradedCachedCount: result.output.stats.degradedCachedCount,
      deadCount: result.output.stats.deadCount,
      elapsedMs: Math.max(0, Date.now() - runStartWallMs)
    });

    return result;
  } finally {
    if (runBudgetTimer !== undefined) {
      clearTimeout(runBudgetTimer);
    }
  }
}
