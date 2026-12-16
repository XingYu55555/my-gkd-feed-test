import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { GitHubRestAdapter } from "../../src/adapters/github/index.js";
import { DEFAULT_AUDIT_POLICY, writeFileAtomic } from "../../src/adapters/storage/index.js";
import { buildCli } from "../../src/composition/cli/index.js";
import {
  CandidatesReportSchema,
  DiscoverStateSchema,
  ErrorCode,
  IsolatedError,
  type RepoSlug,
  RepoSlugSchema,
  VerifiedSourcesOutputSchema
} from "../../src/contracts/index.js";
import { extractNormalizedSubscription, sha256Hex } from "../../src/domain/index.js";
import {
  type DiscoverProgressEvent,
  MAX_DISCOVER_TIMEOUT_MS,
  runDiscover
} from "../../src/stages/discover/run-discover.js";
import { isPriorStateTerminallyDead } from "../../src/stages/discover/utils.js";
import { verifyAndRankOutcomes } from "../../src/stages/discover/verify/verify-and-rank.js";
import { makeDefaultSubscribeConfig } from "../aggregate/helpers.js";
import {
  MockGitHubApi,
  MockSsrfHttp,
  makeDefaultDiscoverConfig,
  makeNeutralSubJson5,
  TempWorkspace
} from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-discover-prog-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new IsolatedError(ErrorCode.BUDGET_EXHAUSTED, "Aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new IsolatedError(ErrorCode.BUDGET_EXHAUSTED, "Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

describe("Discover progress reporting, budget safety, and GitHubRestAdapter JSON hardening", () => {
  it("emits progress events, keeps runBudgetMs exempt from failure counting, and counts perSourceTimeoutMs as ERR_TIMEOUT toward DEAD", async () => {
    const ws = new TempWorkspace("gkd-budget-test-");
    tempDirs.push(ws.root);

    const fastUrl = "https://feed.example.test/fast.json5";
    const slowUrl = "https://feed.example.test/slow.json5";
    const fastBody = makeNeutralSubJson5({
      id: 1,
      name: "Fast",
      version: 1,
      apps: [
        { id: "com.example.fast", groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }] }
      ]
    });
    const slowBody = makeNeutralSubJson5({
      id: 2,
      name: "Slow",
      version: 1,
      apps: [
        { id: "com.example.slow", groups: [{ key: 0, name: "Splash", rules: '[text="关闭"]' }] }
      ]
    });

    const cfg = makeDefaultDiscoverConfig({
      pinned: [
        { type: "url", id: "fast", url: fastUrl },
        { type: "url", id: "slow", url: slowUrl }
      ],
      limits: {
        ...makeDefaultDiscoverConfig().limits,
        maxConsecutiveFailures: 2
      }
    });
    await ws.writeConfig(cfg);

    const mockHttp = new MockSsrfHttp();
    mockHttp.on(fastUrl, fastBody);
    mockHttp.on(slowUrl, async (u, opts) => {
      await delayAbortable(400, opts.signal);
      return {
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        body: new TextEncoder().encode(slowBody)
      };
    });

    const deps = ws.makeDeps({ ssrfHttp: mockHttp });

    // Part 1: Whole-run runBudgetMs -> BUDGET_EXHAUSTED, partialRun=true, consecutiveFailures stays 0
    const events: DiscoverProgressEvent[] = [];
    const res1 = await runDiscover(deps, {
      runBudgetMs: 80,
      onProgress: (ev) => events.push(ev)
    });

    expect(events.some((e) => e.phase === "candidates_collected")).toBe(true);
    expect(events.filter((e) => e.phase === "source_probed")).toHaveLength(2);
    expect(events[events.length - 1]?.phase).toBe("completed");

    expect(res1.output.stats.verifiedCount).toBe(1);
    expect(res1.output.stats.deadCount).toBe(0);
    expect(res1.output.partialRun).toBe(true);
    expect(res1.output.warnings).toContain("DISCOVER_BUDGET_EXHAUSTED");

    const slowCand = res1.candidates.items.find((i) => i.primaryUrl === slowUrl);
    expect(slowCand?.disposition).toBe("PROBE_ERROR");
    expect(slowCand?.reasonCode).toBe(ErrorCode.BUDGET_EXHAUSTED);
    const slowState = slowCand ? res1.state.sources[slowCand.sourceId] : undefined;
    expect(slowState?.consecutiveFailures).toBe(0);

    // Round 2: when both sources exceed whole-run runBudgetMs -> 0 alive triggers ERR_ZERO_ALIVE_FUSE
    // without overwriting previous verified-sources.json or incrementing consecutiveFailures
    const verifiedPath = path.join(ws.root, ".cache/discover/verified-sources.json");
    const prevVerifiedRaw = readFileSync(verifiedPath, "utf8");
    mockHttp.on(fastUrl, async (u, opts) => {
      await delayAbortable(250, opts.signal);
      return {
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        body: new TextEncoder().encode(fastBody)
      };
    });
    await expect(runDiscover(deps, { runBudgetMs: 30 })).rejects.toMatchObject({
      code: ErrorCode.ERR_ZERO_ALIVE_FUSE
    });
    expect(readFileSync(verifiedPath, "utf8")).toBe(prevVerifiedRaw);

    // Part 2: perSourceTimeoutMs (without runBudgetMs) -> ERR_TIMEOUT, increments consecutiveFailures -> DEAD at threshold!
    mockHttp.on(fastUrl, fastBody);
    mockHttp.on(slowUrl, slowBody);
    const primeRes = await runDiscover(deps);
    expect(primeRes.output.stats.verifiedCount).toBe(2);
    const slowId = primeRes.output.sources.find((s) => s.resolvedUrl === slowUrl)?.sourceId;
    expect(slowId).toBeDefined();

    mockHttp.on(slowUrl, async (u, opts) => {
      await delayAbortable(400, opts.signal);
      return {
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        body: new TextEncoder().encode(slowBody)
      };
    });

    const timeoutR1 = await runDiscover(deps, { perSourceTimeoutMs: 80 });
    expect(timeoutR1.output.partialRun).toBe(false);
    expect(timeoutR1.output.warnings).not.toContain("DISCOVER_BUDGET_EXHAUSTED");
    expect(timeoutR1.output.stats.verifiedCount).toBe(1);
    expect(timeoutR1.output.stats.degradedCachedCount).toBe(0);
    const slowCandTimeout1 = timeoutR1.candidates.items.find((i) => i.primaryUrl === slowUrl);
    expect(slowCandTimeout1?.disposition).toBe("PROBE_ERROR");
    expect(slowCandTimeout1?.reasonCode).toBe(ErrorCode.ERR_TIMEOUT);
    if (slowId) {
      expect(timeoutR1.state.sources[slowId]?.consecutiveFailures).toBe(1);
      expect(timeoutR1.state.sources[slowId]?.lastCachedBlobPath).toBeUndefined();
    }

    // 2nd perSourceTimeoutMs hits maxConsecutiveFailures=2 -> DEAD with ERR_TIMEOUT
    const timeoutR2 = await runDiscover(deps, { perSourceTimeoutMs: 80 });
    expect(timeoutR2.output.partialRun).toBe(false);
    expect(timeoutR2.output.stats.verifiedCount).toBe(1);
    expect(timeoutR2.output.stats.deadCount).toBe(1);
    const slowCandDead = timeoutR2.candidates.items.find((i) => i.primaryUrl === slowUrl);
    expect(slowCandDead?.disposition).toBe("DEAD");
    expect(slowCandDead?.reasonCode).toBe(ErrorCode.ERR_TIMEOUT);
  });

  it("enforces blacklist, maxAggregatorHop, self.nodeId, and self.repo across rounds without ever degrading to DEGRADED_CACHED", async () => {
    const ws = new TempWorkspace("gkd-policy-cache-");
    tempDirs.push(ws.root);

    const repoA = RepoSlugSchema.parse("owner-a/pinned-a");
    const repoB = RepoSlugSchema.parse("owner-b/pinned-b");
    const urlA = "https://raw.githubusercontent.com/owner-a/pinned-a/main/dist/gkd.json5";
    const urlB = "https://raw.githubusercontent.com/owner-b/pinned-b/main/dist/gkd.json5";

    const subA = makeNeutralSubJson5({
      id: 11,
      name: "SubA",
      version: 1,
      apps: [{ id: "com.example.a", groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }] }]
    });
    const subB = makeNeutralSubJson5({
      id: 12,
      name: "SubB",
      version: 1,
      apps: [{ id: "com.example.b", groups: [{ key: 0, name: "Popup", rules: '[text="关闭"]' }] }]
    });

    const mockHttp = new MockSsrfHttp();
    mockHttp.on(urlA, subA);
    mockHttp.on(urlB, subB);

    const mockApi = new MockGitHubApi();
    let slowMetaForA = false;
    mockApi.repoMetaImpl = async (repo, _etag, signal) => {
      if (repo === repoA && slowMetaForA) {
        await delayAbortable(250, signal);
      }
      return {
        notModified: false,
        meta: {
          fullName: repo,
          archived: false,
          disabled: false,
          defaultBranch: "main",
          stars: 10,
          size: 100
        }
      };
    };

    const baseCfg = makeDefaultDiscoverConfig({
      pinned: [
        { type: "repo", repo: repoA },
        { type: "repo", repo: repoB }
      ]
    });
    await ws.writeConfig(baseCfg);
    const deps = ws.makeDeps({ ssrfHttp: mockHttp, githubApi: mockApi });

    // Round 1: Both pinned repos succeed and populate local cache
    const r1 = await runDiscover(deps);
    expect(r1.output.stats.verifiedCount).toBe(2);

    // Round 2a: Blacklist repoA's resolved URL prefix AND make repoA metadata fetch exceed perSourceTimeoutMs
    // -> stateless probe never resurrects DEGRADED_CACHED; repoA is skipped (PROBE_ERROR)
    slowMetaForA = true;
    await ws.writeConfig({
      ...baseCfg,
      blacklist: {
        repos: [],
        urlPrefixes: ["https://raw.githubusercontent.com/owner-a/pinned-a/main/dist/"]
      }
    });

    const r2Timeout = await runDiscover(deps, { perSourceTimeoutMs: 60 });
    expect(r2Timeout.output.stats.verifiedCount).toBe(1);
    expect(r2Timeout.output.stats.degradedCachedCount).toBe(0);
    expect(r2Timeout.output.sources.map((s) => s.sourceId)).toEqual(["gh:owner-b/pinned-b"]);

    // Round 2b: When metadata succeeds, blacklisted URL is strictly blocked with BLOCKED_BLACKLIST
    slowMetaForA = false;
    const r2 = await runDiscover(deps);
    expect(r2.output.stats.verifiedCount).toBe(1);
    expect(r2.output.stats.degradedCachedCount).toBe(0);
    expect(r2.output.sources.map((s) => s.sourceId)).toEqual(["gh:owner-b/pinned-b"]);

    const candA = r2.candidates.items.find((c) => c.sourceId === "gh:owner-a/pinned-a");
    expect(candA?.disposition).toBe("BLOCKED_BLACKLIST");
    expect(candA?.reasonCode).toBe(ErrorCode.BLOCKED_BLACKLIST);

    // Round 3: Also verify maxAggregatorHop policy invalidates cached DEGRADED_CACHED for aggregators
    const aggRepo = RepoSlugSchema.parse("owner-agg/feed-agg");
    const aggMetaUrl = "https://raw.githubusercontent.com/owner-agg/feed-agg/main/feed.meta.json";
    const aggSubUrl = "https://raw.githubusercontent.com/owner-agg/feed-agg/main/dist/agg.json5";
    mockHttp.on(
      aggMetaUrl,
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "node-agg-1",
        kind: "aggregator",
        hop: 1,
        artifactPath: "dist/agg.json5",
        upstreams: ["other/src"]
      })
    );
    mockHttp.on(
      aggSubUrl,
      makeNeutralSubJson5({
        id: 13,
        name: "AggSub",
        version: 1,
        apps: [
          { id: "com.example.agg", groups: [{ key: 0, name: "Agg", rules: '[text="跳过广告"]' }] }
        ]
      })
    );

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: repoB },
          { type: "repo", repo: aggRepo }
        ],
        limits: { ...makeDefaultDiscoverConfig().limits, maxAggregatorHop: 1 }
      })
    );
    const r3 = await runDiscover(deps);
    expect(r3.output.stats.verifiedCount).toBe(2);

    // Lower maxAggregatorHop to 0 -> rejected as SKIPPED_MAX_HOP (never degrades to DEGRADED_CACHED)
    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: repoB },
          { type: "repo", repo: aggRepo }
        ],
        limits: { ...makeDefaultDiscoverConfig().limits, maxAggregatorHop: 0 }
      })
    );
    const r4 = await runDiscover(deps);
    expect(r4.output.stats.verifiedCount).toBe(1);
    expect(r4.output.stats.degradedCachedCount).toBe(0);
    expect(r4.output.sources.map((s) => s.sourceId)).toEqual(["gh:owner-b/pinned-b"]);
    const candAgg = r4.candidates.items.find((c) => c.sourceId === "gh:owner-agg/feed-agg");
    expect(candAgg?.disposition).toBe("SKIPPED_MAX_HOP");

    // Round 5: Re-verify aggRepo, then change self.nodeId to match aggRepo's nodeId -> SKIPPED_SELF
    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: repoB },
          { type: "repo", repo: aggRepo }
        ],
        limits: { ...makeDefaultDiscoverConfig().limits, maxAggregatorHop: 1 }
      })
    );
    const r5Prime = await runDiscover(deps);
    expect(r5Prime.output.stats.verifiedCount).toBe(2);

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: "self-user/my-gkd-feed", nodeId: "node-agg-1" },
        pinned: [
          { type: "repo", repo: repoB },
          { type: "repo", repo: aggRepo }
        ],
        limits: { ...makeDefaultDiscoverConfig().limits, maxAggregatorHop: 1 }
      })
    );
    const r5SelfNode = await runDiscover(deps);
    expect(r5SelfNode.output.stats.verifiedCount).toBe(1);
    expect(r5SelfNode.output.stats.degradedCachedCount).toBe(0);
    expect(r5SelfNode.output.sources.map((s) => s.sourceId)).toEqual(["gh:owner-b/pinned-b"]);
    const candSelfNode = r5SelfNode.candidates.items.find(
      (c) => c.sourceId === "gh:owner-agg/feed-agg"
    );
    expect(candSelfNode?.disposition).toBe("SKIPPED_SELF");
    expect(candSelfNode?.reasonCode).toBe("SKIPPED_SELF");

    // Round 6: Also verify self.repo change rejects a previously cached repo as SKIPPED_SELF
    const repoC = RepoSlugSchema.parse("owner-c/pinned-c");
    const urlC = "https://raw.githubusercontent.com/owner-c/pinned-c/main/dist/gkd.json5";
    mockHttp.on(
      urlC,
      makeNeutralSubJson5({
        id: 14,
        name: "SubC",
        version: 1,
        apps: [
          { id: "com.example.c", groups: [{ key: 0, name: "Banner", rules: '[text="关闭"]' }] }
        ]
      })
    );
    mockApi.repoMetaImpl = async (repo) => ({
      notModified: false,
      meta: {
        fullName: repo,
        archived: false,
        disabled: false,
        defaultBranch: "main",
        stars: 10,
        size: 100
      }
    });
    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: repoB },
          { type: "repo", repo: repoC }
        ]
      })
    );
    const r6Prime = await runDiscover(deps);
    expect(r6Prime.output.stats.verifiedCount).toBe(2);

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: repoC },
        pinned: [
          { type: "repo", repo: repoB },
          { type: "repo", repo: repoC }
        ]
      })
    );
    const r6SelfRepo = await runDiscover(deps);
    expect(r6SelfRepo.output.stats.verifiedCount).toBe(1);
    expect(r6SelfRepo.output.stats.degradedCachedCount).toBe(0);
    expect(r6SelfRepo.output.sources.map((s) => s.sourceId)).toEqual(["gh:owner-b/pinned-b"]);
    const candSelfRepo = r6SelfRepo.candidates.items.find(
      (c) => c.sourceId === "gh:owner-c/pinned-c"
    );
    expect(candSelfRepo?.disposition).toBe("SKIPPED_SELF");
    expect(candSelfRepo?.reasonCode).toBe("SKIPPED_SELF");
  });

  it("enforces maxConcurrency strictly on abort and leaves zero lingering tasks when runDiscover returns", async () => {
    const ws = new TempWorkspace("gkd-concurrency-abort-");
    tempDirs.push(ws.root);

    const urls = [
      "https://slow.example.test/s1.json5",
      "https://slow.example.test/s2.json5",
      "https://slow.example.test/s3.json5"
    ];
    const fastUrl = "https://fast.example.test/ok.json5";

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          ...urls.map((u, i) => ({ type: "url" as const, id: `slow-${i}`, url: u })),
          { type: "url", id: "fast", url: fastUrl }
        ],
        limits: {
          ...makeDefaultDiscoverConfig().limits,
          maxConcurrency: 1
        }
      })
    );

    let inFlight = 0;
    let peakInFlight = 0;
    let abortedCount = 0;

    const mockHttp = new MockSsrfHttp();
    for (const u of urls) {
      mockHttp.on(u, async (reqUrl, opts) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          await delayAbortable(500, opts.signal);
          return {
            status: 200,
            finalUrl: reqUrl,
            contentType: "application/json",
            body: new TextEncoder().encode(
              makeNeutralSubJson5({
                id: 90,
                name: "Slow",
                apps: [
                  {
                    id: "com.example.slow",
                    groups: [{ key: 0, name: "S", rules: '[text="跳过"]' }]
                  }
                ]
              })
            )
          };
        } catch (err) {
          if (opts.signal?.aborted) abortedCount += 1;
          throw err;
        } finally {
          inFlight -= 1;
        }
      });
    }
    mockHttp.on(
      fastUrl,
      makeNeutralSubJson5({
        id: 91,
        name: "Fast",
        apps: [{ id: "com.example.fast", groups: [{ key: 0, name: "F", rules: '[text="跳过"]' }] }]
      })
    );

    const deps = ws.makeDeps({ ssrfHttp: mockHttp });
    const startedAt = Date.now();
    const res = await runDiscover(deps, { perSourceTimeoutMs: 40 });
    const elapsedMs = Date.now() - startedAt;

    expect(peakInFlight).toBeLessThanOrEqual(1);
    expect(inFlight).toBe(0);
    expect(abortedCount).toBe(3);
    // 3 * 500ms = 1500ms uncancelled; cancellation must complete well below 900ms even with Windows disk I/O
    expect(elapsedMs).toBeLessThan(900);
    expect(res.output.stats.verifiedCount).toBe(1);
    expect(res.output.partialRun).toBe(false);
    const slowItems = res.candidates.items.filter((i) =>
      i.primaryUrl?.includes("slow.example.test")
    );
    expect(slowItems).toHaveLength(3);
    for (const item of slowItems) {
      expect(item.disposition).toBe("PROBE_ERROR");
      expect(item.reasonCode).toBe(ErrorCode.ERR_TIMEOUT);
      expect(res.state.sources[item.sourceId]?.consecutiveFailures).toBe(1);
    }
  });

  it("counts slow gitIdentity resolution against whole-run runBudgetMs and bounds identity resolution at deadline", async () => {
    // Sub-case A: 90ms identity resolution inside a 150ms runBudgetMs must leave ~60ms, not reset a new 150ms timer
    const wsA = new TempWorkspace("gkd-identity-budget-a-");
    tempDirs.push(wsA.root);

    const slowUrl = "https://slow-id.example.test/sub.json5";
    await wsA.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: "" },
        pinned: [{ type: "url", id: "slow", url: slowUrl }]
      })
    );

    const mockHttpA = new MockSsrfHttp();
    mockHttpA.on(slowUrl, async (u, opts) => {
      await delayAbortable(500, opts.signal);
      return {
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        body: new TextEncoder().encode(
          makeNeutralSubJson5({
            id: 301,
            name: "Slow",
            apps: [{ id: "com.example.s", groups: [{ key: 0, name: "S", rules: '[text="跳过"]' }] }]
          })
        )
      };
    });

    const slowGitIdentityA = {
      async getOriginRemoteUrl(signal?: AbortSignal): Promise<string | null> {
        await delayAbortable(90, signal).catch(() => {});
        return signal?.aborted ? null : "https://github.com/alice/my-feed.git";
      },
      async getCurrentBranch(): Promise<string | null> {
        return "main";
      }
    };

    const depsA = wsA.makeDeps({ ssrfHttp: mockHttpA, gitIdentity: slowGitIdentityA });
    const t0A = Date.now();
    const resA = await runDiscover(depsA, { runBudgetMs: 150 });
    const elapsedA = Date.now() - t0A;

    // Previously 90ms + 150ms >= 240ms; with a single absolute deadline it completes around 150ms
    expect(elapsedA).toBeLessThan(230);
    expect(resA.output.partialRun).toBe(true);
    expect(resA.output.warnings).toContain("DISCOVER_BUDGET_EXHAUSTED");
    const candA = resA.candidates.items.find((i) => i.primaryUrl === slowUrl);
    expect(candA?.reasonCode).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(resA.state.sources[candA?.sourceId ?? ""]?.consecutiveFailures).toBe(0);

    // Sub-case B: gitIdentity slower than entire runBudgetMs (400ms > 60ms) is bounded at deadline
    const wsB = new TempWorkspace("gkd-identity-budget-b-");
    tempDirs.push(wsB.root);
    await wsB.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: "" },
        pinned: [{ type: "url", id: "slow", url: slowUrl }]
      })
    );

    const stallingGitIdentity = {
      async getOriginRemoteUrl(): Promise<string | null> {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return "https://github.com/alice/my-feed.git";
      },
      async getCurrentBranch(): Promise<string | null> {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return "main";
      }
    };

    const depsB = wsB.makeDeps({ ssrfHttp: mockHttpA, gitIdentity: stallingGitIdentity });
    const t0B = Date.now();
    const resB = await runDiscover(depsB, { runBudgetMs: 60 });
    const elapsedB = Date.now() - t0B;

    expect(elapsedB).toBeLessThan(250);
    expect(resB.output.partialRun).toBe(true);
    expect(resB.output.warnings).toContain("DISCOVER_BUDGET_EXHAUSTED");
  });

  it("enforces whole-run runBudgetMs across collect-candidates search and keeps budget exhaustion distinct from real ERR_TIMEOUT", async () => {
    const ws = new TempWorkspace("gkd-run-budget-");
    tempDirs.push(ws.root);

    const pinnedUrl = "https://feed.example.test/pinned.json5";
    const pinnedBody = makeNeutralSubJson5({
      id: 201,
      name: "Pinned",
      apps: [
        { id: "com.example.pin", groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }] }
      ]
    });

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [{ type: "url", id: "pin", url: pinnedUrl }],
        discover: {
          ...makeDefaultDiscoverConfig().discover,
          enabled: true,
          maxProbeCandidates: 15
        },
        limits: {
          ...makeDefaultDiscoverConfig().limits,
          maxConsecutiveFailures: 2
        }
      })
    );

    const mockHttp = new MockSsrfHttp();
    mockHttp.on(pinnedUrl, pinnedBody);

    const mockApi = new MockGitHubApi();
    let searchAttempts = 0;
    let searchAborted = false;
    mockApi.searchImpl = async ({ signal }) => {
      searchAttempts += 1;
      try {
        await delayAbortable(300, signal);
        return [];
      } catch (err) {
        if (signal?.aborted) searchAborted = true;
        throw err;
      }
    };

    const deps = ws.makeDeps({ ssrfHttp: mockHttp, githubApi: mockApi });

    // 1) Whole-run runBudgetMs=25ms must abort collect-candidates search promptly (well under 3 * 300ms = 900ms)
    const t0 = Date.now();
    const budgetRes = await runDiscover(deps, { runBudgetMs: 25 });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(600);
    expect(searchAttempts).toBeLessThan(3);
    expect(searchAborted).toBe(true);
    expect(budgetRes.output.partialRun).toBe(true);
    expect(budgetRes.output.warnings).toContain("DISCOVER_BUDGET_EXHAUSTED");
    // Already-collected pinned candidate was kept, marked budget-exhausted, and consecutiveFailures stayed 0
    const pinCand = budgetRes.candidates.items.find((i) => i.primaryUrl === pinnedUrl);
    expect(pinCand?.reasonCode).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(budgetRes.state.sources[pinCand?.sourceId ?? ""]?.consecutiveFailures).toBe(0);

    // 2) Separate regression: real network ERR_TIMEOUT (no budget exhaustion) MUST increment consecutiveFailures toward DEAD per design.md:792
    const ws2 = new TempWorkspace("gkd-real-timeout-");
    tempDirs.push(ws2.root);
    const okUrl = "https://feed.example.test/healthy.json5";
    const timeoutUrl = "https://feed.example.test/net-timeout.json5";
    await ws2.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "url", id: "ok", url: okUrl },
          { type: "url", id: "to", url: timeoutUrl }
        ],
        limits: {
          ...makeDefaultDiscoverConfig().limits,
          maxConsecutiveFailures: 2
        }
      })
    );

    const mockHttp2 = new MockSsrfHttp();
    mockHttp2.on(okUrl, pinnedBody);
    mockHttp2.on(
      timeoutUrl,
      makeNeutralSubJson5({
        id: 202,
        name: "TimeoutTarget",
        apps: [
          { id: "com.example.to", groups: [{ key: 0, name: "Popup", rules: '[text="关闭"]' }] }
        ]
      })
    );
    const deps2 = ws2.makeDeps({ ssrfHttp: mockHttp2 });

    // Round 1: both alive
    const netR1 = await runDiscover(deps2);
    expect(netR1.output.stats.verifiedCount).toBe(2);

    // Round 2: real network ERR_TIMEOUT -> PROBE_ERROR (not DEGRADED_CACHED) with consecutiveFailures = 1
    const timeoutId = netR1.output.sources.find((s) => s.resolvedUrl === timeoutUrl)?.sourceId;
    mockHttp2.on(timeoutUrl, async () => {
      throw new IsolatedError(ErrorCode.ERR_TIMEOUT, "TTFB timeout exceeded (5000ms)");
    });
    const netR2 = await runDiscover(deps2);
    expect(netR2.output.partialRun).toBe(false);
    expect(netR2.output.stats.verifiedCount).toBe(1);
    expect(netR2.output.stats.degradedCachedCount).toBe(0);
    expect(netR2.candidates.items.find((c) => c.primaryUrl === timeoutUrl)?.disposition).toBe(
      "PROBE_ERROR"
    );
    if (timeoutId) {
      expect(netR2.state.sources[timeoutId]?.consecutiveFailures).toBe(1);
    }

    // Round 3: 2nd real network ERR_TIMEOUT hits maxConsecutiveFailures=2 -> DEAD!
    const netR3 = await runDiscover(deps2);
    expect(netR3.output.stats.verifiedCount).toBe(1);
    expect(netR3.output.stats.deadCount).toBe(1);
    const toCand3 = netR3.candidates.items.find((c) => c.primaryUrl === timeoutUrl);
    expect(toCand3?.disposition).toBe("DEAD");
    expect(toCand3?.reasonCode).toBe(ErrorCode.ERR_TIMEOUT);
  });

  it("writes --progress to stderr without polluting --json stdout (including non-empty probes) and rejects --progress --quiet", async () => {
    const ws = makeTempDir();
    // Pin a bare loopback URL so SSRF guard rejects immediately offline without external network access,
    // exercising non-empty candidate probing and source_probed stderr lines.
    const cfg = makeDefaultDiscoverConfig({
      pinned: [{ type: "url", id: "blocked-local", url: "https://127.0.0.1/blocked.json5" }]
    });
    await writeFileAtomic(path.join(ws, "config/sources.json"), JSON.stringify(cfg, null, 2));

    let stdoutBuf = "";
    let stderrBuf = "";
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;

    try {
      const cli = buildCli(ws);
      await cli.parseAsync(["node", "gkd-feed", "discover", "--json", "--progress"]);

      // Mutually exclusive --progress and --quiet must be rejected
      const cliConflict = buildCli(ws);
      await expect(
        cliConflict.parseAsync(["node", "gkd-feed", "discover", "--progress", "--quiet"])
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }

    // stdout MUST be strictly valid JSON with partialRun exposed and zero progress lines
    const parsed = JSON.parse(stdoutBuf) as {
      totalProbed: number;
      verifiedCount: number;
      partialRun: boolean;
    };
    expect(parsed.totalProbed).toBe(1);
    expect(parsed.verifiedCount).toBe(0);
    expect(parsed.partialRun).toBe(false);
    // stderr MUST receive all 3 progress phases including non-empty source_probed
    expect(stderrBuf).toContain("[discover] probing 1 candidate(s)");
    expect(stderrBuf).toContain("[discover] 1/1 url:");
    expect(stderrBuf).toContain("[discover] done:");
  });

  it("runs full-pipeline 'run --progress --json' with non-empty probe/output keeping stdout clean JSON and stderr carrying 3-phase progress", async () => {
    const ws = makeTempDir();
    const cfg = makeDefaultDiscoverConfig({
      pinned: [{ type: "url", id: "blocked-local", url: "https://127.0.0.1/blocked.json5" }]
    });
    await writeFileAtomic(path.join(ws, "config/sources.json"), JSON.stringify(cfg, null, 2));
    await writeFileAtomic(
      path.join(ws, "config/audit-policy.json"),
      JSON.stringify(DEFAULT_AUDIT_POLICY, null, 2)
    );
    await writeFileAtomic(
      path.join(ws, "config/audit-decisions.json"),
      JSON.stringify({ schemaVersion: 1, decisions: {} }, null, 2)
    );
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(
        makeDefaultSubscribeConfig({
          apps: { mode: "allowlist", allowlist: ["com.example.local"], blocklist: [] }
        }),
        null,
        2
      )
    );
    await writeFileAtomic(
      path.join(ws, "custom/apps/com.example.local.json5"),
      JSON.stringify(
        {
          id: "com.example.local",
          name: "Local Test App",
          groups: [
            {
              key: 0,
              name: "Splash",
              activityIds: ".Main",
              rules: [{ key: 1, matches: '[text="跳过"]' }]
            }
          ]
        },
        null,
        2
      )
    );

    let stdoutBuf = "";
    let stderrBuf = "";
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;

    try {
      await buildCli(ws).parseAsync(["node", "gkd-feed", "run", "--progress", "--json"]);
      await expect(
        buildCli(ws).parseAsync(["node", "gkd-feed", "run", "--progress", "--quiet"])
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }

    const parsed = JSON.parse(stdoutBuf) as {
      changed: boolean;
      version: number;
      totalRules: number;
      partialRun: boolean;
    };
    expect(parsed.changed).toBe(true);
    expect(parsed.version).toBe(1);
    expect(parsed.totalRules).toBe(1);
    expect(parsed.partialRun).toBe(false);

    expect(stderrBuf).toContain("[discover] probing 1 candidate(s)");
    expect(stderrBuf).toContain("[discover] 1/1 url:");
    expect(stderrBuf).toContain("[discover] done:");
  });

  it("isolates malformed JSON and unexpected payload shapes from GitHub API as IsolatedError(ERR_INVALID_JSON5)", async () => {
    let nextBody = "{not valid json";
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(nextBody);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const adapter = new GitHubRestAdapter({ apiBaseUrl: `http://127.0.0.1:${addr.port}` });
    const repo = "example/broken" as RepoSlug;

    try {
      // 1) Invalid JSON syntax
      nextBody = "{not valid json";
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 2) null root payload across endpoints
      nextBody = "null";
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(adapter.listContents(repo, "dist")).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(adapter.getLatestReleaseAssets(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 3) items: [null] in searchRepositories
      nextBody = JSON.stringify({ items: [null] });
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });

      // 4) assets: [null] in getLatestReleaseAssets
      nextBody = JSON.stringify({ assets: [null] });
      await expect(adapter.getLatestReleaseAssets(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 5) String "false" for boolean archived field must be rejected, not coerced to true
      nextBody = JSON.stringify({ full_name: "example/broken", archived: "false" });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      nextBody = JSON.stringify({
        items: [{ full_name: "example/broken", archived: "false" }]
      });
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });

      // 6) Empty object {} must be rejected instead of passing with defaults
      nextBody = "{}";
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });
      await expect(adapter.getLatestReleaseAssets(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(adapter.listContents(repo, "dist")).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 7) Fractional stargazers_count / size and invalid pushed_at must be rejected as IsolatedError
      nextBody = JSON.stringify({
        full_name: "example/broken",
        archived: false,
        stargazers_count: 1.5,
        size: 10
      });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      nextBody = JSON.stringify({
        full_name: "example/broken",
        archived: false,
        stargazers_count: 10,
        size: 2.5
      });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      nextBody = JSON.stringify({
        full_name: "example/broken",
        archived: false,
        stargazers_count: 10,
        size: 10,
        pushed_at: "not-a-valid-iso-date"
      });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
    } finally {
      await adapter.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isolates fractional stars and invalid pushed_at per source without crashing real persistence or corrupting storage", async () => {
    const ws = new TempWorkspace("gkd-invalid-fields-");
    tempDirs.push(ws.root);

    const goodRepo = RepoSlugSchema.parse("owner-good/good-repo");
    const badStarsRepo = RepoSlugSchema.parse("owner-bad/frac-stars");
    const badDateRepo = RepoSlugSchema.parse("owner-bad/bad-pushed");

    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === `/repos/${goodRepo}`) {
        res.end(
          JSON.stringify({
            full_name: goodRepo,
            archived: false,
            disabled: false,
            default_branch: "main",
            stargazers_count: 42,
            size: 100,
            pushed_at: "2026-12-01T12:00:00Z"
          })
        );
        return;
      }
      if (req.url === `/repos/${badStarsRepo}`) {
        res.end(
          JSON.stringify({
            full_name: badStarsRepo,
            archived: false,
            disabled: false,
            default_branch: "main",
            stargazers_count: 1.5,
            size: 100,
            pushed_at: "2026-12-01T12:00:00Z"
          })
        );
        return;
      }
      if (req.url === `/repos/${badDateRepo}`) {
        res.end(
          JSON.stringify({
            full_name: badDateRepo,
            archived: false,
            disabled: false,
            default_branch: "main",
            stargazers_count: 10,
            size: 100,
            pushed_at: "yesterday"
          })
        );
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const githubApi = new GitHubRestAdapter({ apiBaseUrl: `http://127.0.0.1:${addr.port}` });

    try {
      const mockHttp = new MockSsrfHttp();
      mockHttp.on(
        `https://raw.githubusercontent.com/${goodRepo}/main/dist/gkd.json5`,
        makeNeutralSubJson5({
          id: 501,
          name: "Good Sub",
          apps: [
            { id: "com.example.good", groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }] }
          ]
        })
      );

      await ws.writeConfig(
        makeDefaultDiscoverConfig({
          pinned: [
            { type: "repo", repo: goodRepo },
            { type: "repo", repo: badStarsRepo },
            { type: "repo", repo: badDateRepo }
          ]
        })
      );

      const deps = ws.makeDeps({ ssrfHttp: mockHttp, githubApi });
      const res = await runDiscover(deps);

      expect(res.output.stats.verifiedCount).toBe(1);
      expect(res.output.sources.map((s) => s.sourceId)).toEqual([`gh:${goodRepo}`]);

      const badStarsCand = res.candidates.items.find((i) => i.sourceId === `gh:${badStarsRepo}`);
      expect(badStarsCand?.disposition).toBe("PROBE_ERROR");
      expect(badStarsCand?.reasonCode).toBe(ErrorCode.ERR_INVALID_JSON5);

      const badDateCand = res.candidates.items.find((i) => i.sourceId === `gh:${badDateRepo}`);
      expect(badDateCand?.disposition).toBe("PROBE_ERROR");
      expect(badDateCand?.reasonCode).toBe(ErrorCode.ERR_INVALID_JSON5);

      // Verify persisted artifacts on disk strictly conform to real schemas
      const persistedVerified = VerifiedSourcesOutputSchema.parse(
        JSON.parse(
          readFileSync(path.join(ws.root, ".cache/discover/verified-sources.json"), "utf8")
        )
      );
      const persistedCandidates = CandidatesReportSchema.parse(
        JSON.parse(readFileSync(path.join(ws.root, ".cache/discover/candidates.json"), "utf8"))
      );
      const persistedState = DiscoverStateSchema.parse(
        JSON.parse(readFileSync(path.join(ws.root, ".cache/discover/discover-state.json"), "utf8"))
      );
      expect(persistedVerified.sources).toHaveLength(1);
      expect(persistedCandidates.items).toHaveLength(3);
      expect(persistedState.lastVerifiedSourceIds).toEqual([`gh:${goodRepo}`]);

      // Also verify verifyAndRankOutcomes pre-validates schemas BEFORE calling blob writes, pruneOrphans, or persistence writes
      let writeBlobCalls = 0;
      let writeFingerprintCalls = 0;
      let pruneCalls = 0;
      let saveVerifiedCalls = 0;
      let saveCandidatesCalls = 0;
      let saveStateCalls = 0;
      const guardedDeps = {
        ...deps,
        blobStore: {
          ...deps.blobStore,
          writeBlob: async (rawBytes: Uint8Array, rawSha256: string) => {
            writeBlobCalls += 1;
            return deps.blobStore.writeBlob(rawBytes, rawSha256);
          },
          writeFingerprintIndex: async (
            index: Parameters<typeof deps.blobStore.writeFingerprintIndex>[0]
          ) => {
            writeFingerprintCalls += 1;
            return deps.blobStore.writeFingerprintIndex(index);
          },
          pruneOrphans: async () => {
            pruneCalls += 1;
            return 0;
          }
        },
        stateStore: {
          ...deps.stateStore,
          saveVerifiedSources: async () => {
            saveVerifiedCalls += 1;
          },
          saveCandidatesReport: async () => {
            saveCandidatesCalls += 1;
          },
          saveState: async () => {
            saveStateCalls += 1;
          }
        }
      };

      const cfgLoaded = await deps.stateStore.loadConfig();
      const healthySubText = makeNeutralSubJson5({
        id: 502,
        name: "Healthy Mixed Sub",
        apps: [
          {
            id: "com.example.healthy",
            groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }]
          }
        ]
      });
      const healthyRawBytes = new TextEncoder().encode(healthySubText);
      const healthySha = sha256Hex(healthyRawBytes);
      const healthyNormalized = extractNormalizedSubscription(
        healthySubText,
        cfgLoaded.limits.maxJsonDepth
      );

      let caughtSchemaErr: unknown;
      try {
        await verifyAndRankOutcomes({
          outcomes: [
            {
              kind: "fetched",
              candidate: {
                sourceId: `gh:${goodRepo}` as (typeof res.output.sources)[0]["sourceId"],
                tier: "pinned",
                mode: "repo",
                repo: goodRepo,
                mirrorUrls: [],
                keepIfRedundant: false,
                isApprovedDiscovered: false,
                isCarryOver: false,
                pinnedOrder: 0
              },
              resolvedUrl: `https://raw.githubusercontent.com/${goodRepo}/main/dist/gkd.json5`,
              mirrorUrls: [],
              locateLevel: 1,
              defaultBranch: "main",
              rawBytes: healthyRawBytes,
              rawFileSha256: healthySha,
              normalized: healthyNormalized,
              repoMeta: {
                archived: false,
                disabled: false,
                defaultBranch: "main",
                stars: 42,
                pushedAt: "2026-12-01T12:00:00Z"
              },
              federation: {
                hasFeedMeta: false,
                hop: 0,
                upstreams: [],
                cycleWarning: false
              },
              sourceKind: "original",
              hasValidLocalCache: false,
              warnings: [],
              rateLimitedFallback: false
            },
            {
              kind: "failed",
              candidate: {
                sourceId: `gh:${badStarsRepo}` as (typeof res.output.sources)[0]["sourceId"],
                tier: "pinned",
                mode: "repo",
                repo: badStarsRepo,
                mirrorUrls: [],
                keepIfRedundant: false,
                isApprovedDiscovered: false,
                isCarryOver: false,
                pinnedOrder: 1
              },
              error: new IsolatedError(ErrorCode.ERR_HTTP_STATUS, "HTTP 500"),
              terminalDead: false,
              hasValidLocalCache: false,
              cachedBlobBytes: null,
              cachedFingerprintIndex: null,
              repoMeta: {
                archived: false,
                disabled: false,
                defaultBranch: "main",
                stars: 1.5
              },
              warnings: [],
              rateLimitedFallback: false
            }
          ],
          preSkippedItems: [],
          config: cfgLoaded,
          selfIdentity: {
            resolvedRepo: "self-user/my-gkd-feed",
            isOfflineIdentity: false,
            identityStatus: "resolved",
            resolvedNodeId: "gh:self-user/my-gkd-feed"
          },
          state: {
            schemaVersion: 1,
            lastVerifiedSourceIds: [],
            seedCache: {},
            sources: {}
          },
          prevState: null,
          deps: guardedDeps,
          nowIso: deps.clock.nowIso(),
          nowMs: deps.clock.now().getTime(),
          initialPartialRun: false,
          runBudgetExhausted: false,
          initialWarnings: []
        });
      } catch (err) {
        caughtSchemaErr = err;
      }

      expect(caughtSchemaErr).toBeInstanceOf(ZodError);
      const zodErr = caughtSchemaErr as ZodError;
      expect(zodErr.issues.some((issue) => issue.path.includes("stars"))).toBe(true);
      expect(writeBlobCalls).toBe(0);
      expect(writeFingerprintCalls).toBe(0);
      expect(pruneCalls).toBe(0);
      expect(saveVerifiedCalls).toBe(0);
      expect(saveCandidatesCalls).toBe(0);
      expect(saveStateCalls).toBe(0);
    } finally {
      await githubApi.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("forbids unverified DEGRADED_CACHED when git origin lookup is aborted by runBudgetMs, while keeping SKIPPED_SELF and branch-only timeouts intact", async () => {
    const sampleRepo = RepoSlugSchema.parse("sample/feed");
    const otherRepo = RepoSlugSchema.parse("other/feed");
    const sampleUrl = `https://raw.githubusercontent.com/${sampleRepo}/main/dist/gkd.json5`;
    const otherRepoUrl = `https://raw.githubusercontent.com/${otherRepo}/main/dist/gkd.json5`;
    const externalUrl = "https://external.example.test/other.json5";

    const sampleBody = makeNeutralSubJson5({
      id: 601,
      name: "Sample Feed",
      apps: [
        { id: "com.example.sample", groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }] }
      ]
    });
    const otherBody = makeNeutralSubJson5({
      id: 602,
      name: "Other Feed",
      apps: [
        { id: "com.example.other", groups: [{ key: 0, name: "Popup", rules: '[text="关闭"]' }] }
      ]
    });

    const makeMockApi = (): MockGitHubApi => {
      const api = new MockGitHubApi();
      api.repoMetaImpl = async (repo) => ({
        notModified: false,
        meta: {
          fullName: repo,
          archived: false,
          disabled: false,
          defaultBranch: "main",
          stars: 10,
          size: 100
        }
      });
      return api;
    };

    // Sub-case A: 2 warmed sources (gh:sample/feed + non-GitHub URL). Empty self.repo, no env identity.
    // Warm up with no origin -> change origin to sample/feed (65ms) -> runBudgetMs: 15 aborts origin lookup.
    const wsA = new TempWorkspace("gkd-origin-abort-mixed-");
    tempDirs.push(wsA.root);
    await wsA.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: "" },
        pinned: [
          { type: "repo", repo: sampleRepo },
          { type: "url", id: "ext", url: externalUrl }
        ]
      })
    );
    const mockHttpA = new MockSsrfHttp();
    mockHttpA.on(sampleUrl, sampleBody);
    mockHttpA.on(externalUrl, otherBody);

    let originModeA: "none" | "slow_sample" | "fast_other_slow_branch" | "fast_sample" = "none";
    const gitIdentityA = {
      async getOriginRemoteUrl(signal?: AbortSignal): Promise<string | null> {
        if (originModeA === "none") return null;
        if (originModeA === "slow_sample") {
          await delayAbortable(65, signal);
          return `https://github.com/${sampleRepo}.git`;
        }
        if (originModeA === "fast_other_slow_branch") {
          return "https://github.com/my-self/other-feed.git";
        }
        return `https://github.com/${sampleRepo}.git`;
      },
      async getCurrentBranch(signal?: AbortSignal): Promise<string | null> {
        if (originModeA === "fast_other_slow_branch") {
          await delayAbortable(80, signal);
          return "main";
        }
        return "main";
      }
    };

    const depsA = wsA.makeDeps({
      ssrfHttp: mockHttpA,
      githubApi: makeMockApi(),
      gitIdentity: gitIdentityA
    });

    const warmA = await runDiscover(depsA);
    expect(warmA.output.stats.verifiedCount).toBe(2);
    const warmedSampleSrc = warmA.output.sources.find((s) => s.sourceId === `gh:${sampleRepo}`);
    expect(warmedSampleSrc).toBeDefined();
    if (!warmedSampleSrc) return;
    const sampleBlobAbsPath = path.join(wsA.root, warmedSampleSrc.cachedBlobPath);
    const sampleFpAbsPath = path.join(wsA.root, warmedSampleSrc.fingerprints.fingerprintIndexPath);
    expect(existsSync(sampleBlobAbsPath)).toBe(true);
    expect(existsSync(sampleFpAbsPath)).toBe(true);

    // Round 2: Change origin to sample/feed (taking ~65ms) and run with runBudgetMs: 15
    // Because runBudgetMs aborts before probing any source, 0 alive -> BUDGET_EXHAUSTED whole-round fuse!
    // Disk artifacts and blobs remain untouched, consecutiveFailures stays 0.
    originModeA = "slow_sample";
    await expect(runDiscover(depsA, { runBudgetMs: 15 })).rejects.toMatchObject({
      code: ErrorCode.BUDGET_EXHAUSTED
    });
    expect(existsSync(sampleBlobAbsPath)).toBe(true);
    expect(existsSync(sampleFpAbsPath)).toBe(true);

    // Round 3: Without tight budget, origin resolves to sample/feed -> SKIPPED_SELF,
    // stale cache pointers are cleared from state, and invalidated blob/index are garbage-collected.
    originModeA = "fast_sample";
    const normalA = await runDiscover(depsA);
    expect(normalA.output.sources.map((s) => s.sourceId)).not.toContain(`gh:${sampleRepo}`);
    expect(normalA.output.stats.verifiedCount).toBe(1);
    const skippedSampleA = normalA.candidates.items.find((i) => i.sourceId === `gh:${sampleRepo}`);
    expect(skippedSampleA?.disposition).toBe("SKIPPED_SELF");
    expect(skippedSampleA?.reasonCode).toBe("SKIPPED_SELF");
    expect(normalA.state.sources[`gh:${sampleRepo}`]?.lastCachedBlobPath).toBeUndefined();
    expect(normalA.state.sources[`gh:${sampleRepo}`]?.lastFingerprintIndexPath).toBeUndefined();
    expect(existsSync(sampleBlobAbsPath)).toBe(false);
    expect(existsSync(sampleFpAbsPath)).toBe(false);

    // Sub-case B: 2 warmed repo sources (gh:sample/feed + gh:other/feed). Both depend on origin identity.
    // When origin lookup is aborted by runBudgetMs: 15, NEITHER may degrade to DEGRADED_CACHED and
    // runDiscover aborts cleanly without publishing unsafe partial verified output or incrementing failures.
    const wsB = new TempWorkspace("gkd-origin-abort-repos-");
    tempDirs.push(wsB.root);
    await wsB.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: "" },
        pinned: [
          { type: "repo", repo: sampleRepo },
          { type: "repo", repo: otherRepo }
        ]
      })
    );
    const mockHttpB = new MockSsrfHttp();
    mockHttpB.on(sampleUrl, sampleBody);
    mockHttpB.on(otherRepoUrl, otherBody);

    let originModeB:
      | "none"
      | "slow_sample"
      | "fast_sample_slow_branch"
      | "fast_sample_throw_branch" = "none";
    const gitIdentityB = {
      async getOriginRemoteUrl(signal?: AbortSignal): Promise<string | null> {
        if (originModeB === "none") return null;
        if (originModeB === "slow_sample") {
          await delayAbortable(65, signal);
        }
        return `https://github.com/${sampleRepo}.git`;
      },
      async getCurrentBranch(signal?: AbortSignal): Promise<string | null> {
        if (originModeB === "fast_sample_slow_branch") {
          await delayAbortable(80, signal);
          return "main";
        }
        if (originModeB === "fast_sample_throw_branch") {
          throw new IsolatedError(ErrorCode.ERR_TIMEOUT, "Branch lookup timed out");
        }
        return "main";
      }
    };

    const depsB = wsB.makeDeps({
      ssrfHttp: mockHttpB,
      githubApi: makeMockApi(),
      gitIdentity: gitIdentityB
    });

    const warmB = await runDiscover(depsB);
    expect(warmB.output.stats.verifiedCount).toBe(2);
    const warmVerifiedSnapshot = readFileSync(
      path.join(wsB.root, ".cache/discover/verified-sources.json"),
      "utf8"
    );

    originModeB = "slow_sample";
    await expect(runDiscover(depsB, { runBudgetMs: 15 })).rejects.toMatchObject({
      code: ErrorCode.BUDGET_EXHAUSTED
    });
    // Disk artifacts must remain untouched (no DEGRADED_CACHED published, consecutiveFailures still 0)
    expect(readFileSync(path.join(wsB.root, ".cache/discover/verified-sources.json"), "utf8")).toBe(
      warmVerifiedSnapshot
    );
    const stateAfterAbortB = DiscoverStateSchema.parse(
      JSON.parse(readFileSync(path.join(wsB.root, ".cache/discover/discover-state.json"), "utf8"))
    );
    expect(stateAfterAbortB.sources[`gh:${sampleRepo}`]?.consecutiveFailures).toBe(0);
    expect(stateAfterAbortB.sources[`gh:${otherRepo}`]?.consecutiveFailures).toBe(0);

    // Sub-case C: When repo identity IS already known and ONLY branch lookup times out/throws,
    // self-exclusion and normal ALIVE behavior remain unaffected.
    originModeB = "fast_sample_slow_branch";
    await expect(runDiscover(depsB, { runBudgetMs: 25 })).rejects.toMatchObject({
      code: ErrorCode.ERR_ZERO_ALIVE_FUSE
    });

    originModeB = "fast_sample_throw_branch";
    const branchThrowRes = await runDiscover(depsB);
    expect(branchThrowRes.output.partialRun).toBe(false);
    expect(branchThrowRes.output.sources.map((s) => s.sourceId)).toEqual([`gh:${otherRepo}`]);
    expect(branchThrowRes.output.sources[0]?.liveness.status).toBe("ALIVE");
    const skippedOnBranchThrow = branchThrowRes.candidates.items.find(
      (i) => i.sourceId === `gh:${sampleRepo}`
    );
    expect(skippedOnBranchThrow?.disposition).toBe("SKIPPED_SELF");
  });

  it("rejects timeout/budget values > 2147483647 at both CLI and runDiscover before probing or disk writes, and accepts 2147483647", async () => {
    const ws = new TempWorkspace("gkd-max-timeout-");
    tempDirs.push(ws.root);

    const healthyUrl = "https://feed.example.test/healthy-20ms.json5";
    const healthyBody = makeNeutralSubJson5({
      id: 701,
      name: "Healthy 20ms",
      apps: [
        { id: "com.example.h20", groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }] }
      ]
    });

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [{ type: "url", id: "h20", url: healthyUrl }],
        limits: {
          ...makeDefaultDiscoverConfig().limits,
          maxConsecutiveFailures: 2
        }
      })
    );

    let fetchCalls = 0;
    const mockHttp = new MockSsrfHttp();
    mockHttp.on(healthyUrl, async (u, opts) => {
      fetchCalls += 1;
      await delayAbortable(20, opts.signal);
      return {
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        body: new TextEncoder().encode(healthyBody)
      };
    });

    const deps = ws.makeDeps({ ssrfHttp: mockHttp });
    const overflowMs = MAX_DISCOVER_TIMEOUT_MS + 1; // 2147483648

    // 1) runDiscover entry validation rejects 2147483648 before any probing or disk writes
    await expect(runDiscover(deps, { runBudgetMs: overflowMs })).rejects.toMatchObject({
      code: ErrorCode.ERR_INVALID_CONFIG
    });
    await expect(runDiscover(deps, { perSourceTimeoutMs: overflowMs })).rejects.toMatchObject({
      code: ErrorCode.ERR_INVALID_CONFIG
    });
    expect(fetchCalls).toBe(0);
    expect(existsSync(path.join(ws.root, ".cache/discover/verified-sources.json"))).toBe(false);
    expect(existsSync(path.join(ws.root, ".cache/discover/discover-state.json"))).toBe(false);

    // 2) CLI parsing rejects 2147483648 for both discover and run commands before any probing or disk writes
    await expect(
      buildCli(ws.root).parseAsync([
        "node",
        "gkd-feed",
        "discover",
        "--budget-ms",
        String(overflowMs)
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws.root).parseAsync([
        "node",
        "gkd-feed",
        "discover",
        "--source-timeout-ms",
        String(overflowMs)
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws.root).parseAsync(["node", "gkd-feed", "run", "--budget-ms", String(overflowMs)])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws.root).parseAsync([
        "node",
        "gkd-feed",
        "run",
        "--source-timeout-ms",
        String(overflowMs)
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(existsSync(path.join(ws.root, ".cache/discover/verified-sources.json"))).toBe(false);

    // 3) 2147483647 (max 32-bit signed int) is accepted and healthy 20ms source succeeds cleanly
    const okRes = await runDiscover(deps, {
      runBudgetMs: MAX_DISCOVER_TIMEOUT_MS,
      perSourceTimeoutMs: MAX_DISCOVER_TIMEOUT_MS
    });
    expect(fetchCalls).toBe(1);
    expect(okRes.output.stats.verifiedCount).toBe(1);
    expect(okRes.output.stats.deadCount).toBe(0);
    expect(okRes.output.sources[0]?.liveness.status).toBe("ALIVE");

    // Also verify CLI accepts 2147483647 without failing option validation (offline loopback target)
    const cliWs = makeTempDir();
    await writeFileAtomic(
      path.join(cliWs, "config/sources.json"),
      JSON.stringify(
        makeDefaultDiscoverConfig({
          pinned: [{ type: "url", id: "blocked-local", url: "https://127.0.0.1/blocked.json5" }]
        }),
        null,
        2
      )
    );
    let cliOut = "";
    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      cliOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      await buildCli(cliWs).parseAsync([
        "node",
        "gkd-feed",
        "discover",
        "--budget-ms",
        String(MAX_DISCOVER_TIMEOUT_MS),
        "--source-timeout-ms",
        String(MAX_DISCOVER_TIMEOUT_MS),
        "--json"
      ]);
    } finally {
      process.stdout.write = origOut;
    }
    const cliJson = JSON.parse(cliOut) as { totalProbed: number; partialRun: boolean };
    expect(cliJson.totalProbed).toBe(1);
    expect(cliJson.partialRun).toBe(false);
  });

  it("never calls pruneOrphans when saveVerifiedSources or saveState throws", async () => {
    const ws = new TempWorkspace("gkd-save-before-gc-");
    tempDirs.push(ws.root);

    const url = "https://feed.example.test/save-order.json5";
    const body = makeNeutralSubJson5({
      id: 801,
      name: "Save Order Feed",
      apps: [
        { id: "com.example.order", groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }] }
      ]
    });

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [{ type: "url", id: "order", url }]
      })
    );
    const mockHttp = new MockSsrfHttp();
    mockHttp.on(url, body);

    const baseDeps = ws.makeDeps({ ssrfHttp: mockHttp });

    // Case 1: saveState throws -> pruneOrphans must be called 0 times
    let pruneCallsOnStateErr = 0;
    const failStateDeps = {
      ...baseDeps,
      blobStore: {
        ...baseDeps.blobStore,
        writeBlob: baseDeps.blobStore.writeBlob.bind(baseDeps.blobStore),
        readVerifiedBlob: baseDeps.blobStore.readVerifiedBlob.bind(baseDeps.blobStore),
        writeFingerprintIndex: baseDeps.blobStore.writeFingerprintIndex.bind(baseDeps.blobStore),
        readFingerprintIndex: baseDeps.blobStore.readFingerprintIndex.bind(baseDeps.blobStore),
        pruneOrphans: async (blobs: ReadonlySet<string>, fps: ReadonlySet<string>) => {
          pruneCallsOnStateErr += 1;
          return baseDeps.blobStore.pruneOrphans(blobs, fps);
        }
      },
      stateStore: {
        loadConfig: baseDeps.stateStore.loadConfig.bind(baseDeps.stateStore),
        loadState: baseDeps.stateStore.loadState.bind(baseDeps.stateStore),
        loadVerifiedSourcesIfPresent: baseDeps.stateStore.loadVerifiedSourcesIfPresent.bind(
          baseDeps.stateStore
        ),
        saveVerifiedSources: baseDeps.stateStore.saveVerifiedSources.bind(baseDeps.stateStore),
        saveCandidatesReport: baseDeps.stateStore.saveCandidatesReport.bind(baseDeps.stateStore),
        saveState: async () => {
          throw new Error("simulated saveState disk failure");
        }
      }
    };
    await expect(runDiscover(failStateDeps)).rejects.toThrow("simulated saveState disk failure");
    expect(pruneCallsOnStateErr).toBe(0);

    // Case 1b (Cold-start crash recovery): saveVerifiedSources succeeded above while saveState failed,
    // so discover-state.json is absent while verified-sources.json has 1 source.
    // On restart with an outage (0 alive), whole-round ERR_ZERO_ALIVE_FUSE MUST still trigger (0 writes, 0 GC)!
    expect(existsSync(path.join(ws.root, ".cache/discover/verified-sources.json"))).toBe(true);
    expect(existsSync(path.join(ws.root, ".cache/discover/discover-state.json"))).toBe(false);
    const verifiedAfterCrash = readFileSync(
      path.join(ws.root, ".cache/discover/verified-sources.json"),
      "utf8"
    );
    const outageHttp = new MockSsrfHttp();
    outageHttp.on(url, () => {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, "HTTP 503 outage");
    });
    let pruneCallsOnRestartFuse = 0;
    const restartDeps = ws.makeDeps({ ssrfHttp: outageHttp });
    await expect(
      runDiscover({
        ...restartDeps,
        blobStore: {
          writeBlob: restartDeps.blobStore.writeBlob.bind(restartDeps.blobStore),
          readVerifiedBlob: restartDeps.blobStore.readVerifiedBlob.bind(restartDeps.blobStore),
          writeFingerprintIndex: restartDeps.blobStore.writeFingerprintIndex.bind(
            restartDeps.blobStore
          ),
          readFingerprintIndex: restartDeps.blobStore.readFingerprintIndex.bind(
            restartDeps.blobStore
          ),
          pruneOrphans: async (blobs, fps) => {
            pruneCallsOnRestartFuse += 1;
            return restartDeps.blobStore.pruneOrphans(blobs, fps);
          }
        }
      })
    ).rejects.toMatchObject({ code: ErrorCode.ERR_ZERO_ALIVE_FUSE });
    expect(pruneCallsOnRestartFuse).toBe(0);
    expect(readFileSync(path.join(ws.root, ".cache/discover/verified-sources.json"), "utf8")).toBe(
      verifiedAfterCrash
    );

    // Case 2: saveVerifiedSources throws -> pruneOrphans must be called 0 times
    let pruneCallsOnVerifiedErr = 0;
    const failVerifiedDeps = {
      ...baseDeps,
      blobStore: {
        ...baseDeps.blobStore,
        writeBlob: baseDeps.blobStore.writeBlob.bind(baseDeps.blobStore),
        readVerifiedBlob: baseDeps.blobStore.readVerifiedBlob.bind(baseDeps.blobStore),
        writeFingerprintIndex: baseDeps.blobStore.writeFingerprintIndex.bind(baseDeps.blobStore),
        readFingerprintIndex: baseDeps.blobStore.readFingerprintIndex.bind(baseDeps.blobStore),
        pruneOrphans: async (blobs: ReadonlySet<string>, fps: ReadonlySet<string>) => {
          pruneCallsOnVerifiedErr += 1;
          return baseDeps.blobStore.pruneOrphans(blobs, fps);
        }
      },
      stateStore: {
        loadConfig: baseDeps.stateStore.loadConfig.bind(baseDeps.stateStore),
        loadState: baseDeps.stateStore.loadState.bind(baseDeps.stateStore),
        loadVerifiedSourcesIfPresent: baseDeps.stateStore.loadVerifiedSourcesIfPresent.bind(
          baseDeps.stateStore
        ),
        saveVerifiedSources: async () => {
          throw new Error("simulated saveVerifiedSources disk failure");
        },
        saveCandidatesReport: baseDeps.stateStore.saveCandidatesReport.bind(baseDeps.stateStore),
        saveState: baseDeps.stateStore.saveState.bind(baseDeps.stateStore)
      }
    };
    await expect(runDiscover(failVerifiedDeps)).rejects.toThrow(
      "simulated saveVerifiedSources disk failure"
    );
    expect(pruneCallsOnVerifiedErr).toBe(0);
  });

  it("does not emit BUDGET_EXHAUSTED when git origin throws ERR_TIMEOUT without runBudgetMs", async () => {
    const sampleRepo = RepoSlugSchema.parse("sample/nonbudget");
    const sampleUrl = `https://raw.githubusercontent.com/${sampleRepo}/main/dist/gkd.json5`;
    const externalUrl = "https://external.example.test/nonbudget.json5";

    const sampleBody = makeNeutralSubJson5({
      id: 901,
      name: "Sample Non-Budget",
      apps: [{ id: "com.example.nb1", groups: [{ key: 0, name: "G1", rules: '[text="跳过"]' }] }]
    });
    const externalBody = makeNeutralSubJson5({
      id: 902,
      name: "External Non-Budget",
      apps: [{ id: "com.example.nb2", groups: [{ key: 0, name: "G2", rules: '[text="关闭"]' }] }]
    });

    const makeMockApi = (): MockGitHubApi => {
      const api = new MockGitHubApi();
      api.repoMetaImpl = async (repo) => ({
        notModified: false,
        meta: {
          fullName: repo,
          archived: false,
          disabled: false,
          defaultBranch: "main",
          stars: 5,
          size: 50
        }
      });
      return api;
    };

    // Sub-case 1: Hybrid workspace (1 repo + 1 standalone URL) without runBudgetMs
    const wsHybrid = new TempWorkspace("gkd-origin-timeout-hybrid-");
    tempDirs.push(wsHybrid.root);
    await wsHybrid.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: "" },
        pinned: [
          { type: "repo", repo: sampleRepo },
          { type: "url", id: "ext", url: externalUrl }
        ]
      })
    );
    const mockHttpHybrid = new MockSsrfHttp();
    mockHttpHybrid.on(sampleUrl, sampleBody);
    mockHttpHybrid.on(externalUrl, externalBody);

    let throwOriginTimeoutHybrid = false;
    const depsHybrid = wsHybrid.makeDeps({
      ssrfHttp: mockHttpHybrid,
      githubApi: makeMockApi(),
      gitIdentity: {
        getOriginRemoteUrl: async () => {
          if (throwOriginTimeoutHybrid) {
            throw new IsolatedError(
              ErrorCode.ERR_TIMEOUT,
              "Git command timed out: git remote get-url origin"
            );
          }
          return null;
        },
        getCurrentBranch: async () => "main"
      }
    });

    const warmHybrid = await runDiscover(depsHybrid);
    expect(warmHybrid.output.stats.verifiedCount).toBe(2);

    // Run without runBudgetMs while git origin throws ERR_TIMEOUT
    throwOriginTimeoutHybrid = true;
    const resHybrid = await runDiscover(depsHybrid);
    expect(resHybrid.output.partialRun).toBe(true);
    expect(resHybrid.output.warnings).toContain("SELF_IDENTITY_UNRESOLVED");
    expect(resHybrid.output.warnings).not.toContain("DISCOVER_BUDGET_EXHAUSTED");
    expect(resHybrid.output.sources.map((s) => s.sourceId)).not.toContain(`gh:${sampleRepo}`);
    expect(resHybrid.output.sources).toHaveLength(1);
    const repoCand = resHybrid.candidates.items.find((i) => i.sourceId === `gh:${sampleRepo}`);
    expect(repoCand?.disposition).toBe("PROBE_ERROR");
    expect(repoCand?.reasonCode).toBe(ErrorCode.ERR_TIMEOUT);
    expect(repoCand?.reasonCode).not.toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(resHybrid.state.sources[`gh:${sampleRepo}`]?.consecutiveFailures).toBe(0);

    // Sub-case 2: Repo-only warmed workspace without runBudgetMs when git origin throws ERR_TIMEOUT
    const wsRepoOnly = new TempWorkspace("gkd-origin-timeout-repo-");
    tempDirs.push(wsRepoOnly.root);
    await wsRepoOnly.writeConfig(
      makeDefaultDiscoverConfig({
        self: { repo: "" },
        pinned: [{ type: "repo", repo: sampleRepo }]
      })
    );
    const mockHttpRepoOnly = new MockSsrfHttp();
    mockHttpRepoOnly.on(sampleUrl, sampleBody);

    let throwOriginTimeoutRepoOnly = false;
    const depsRepoOnly = wsRepoOnly.makeDeps({
      ssrfHttp: mockHttpRepoOnly,
      githubApi: makeMockApi(),
      gitIdentity: {
        getOriginRemoteUrl: async () => {
          if (throwOriginTimeoutRepoOnly) {
            throw new IsolatedError(
              ErrorCode.ERR_TIMEOUT,
              "Git command timed out: git remote get-url origin"
            );
          }
          return null;
        },
        getCurrentBranch: async () => "main"
      }
    });

    const warmRepoOnly = await runDiscover(depsRepoOnly);
    expect(warmRepoOnly.output.stats.verifiedCount).toBe(1);

    throwOriginTimeoutRepoOnly = true;
    let caughtErr: unknown;
    try {
      await runDiscover(depsRepoOnly);
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(Error);
    const fatal = caughtErr as { code?: string; message?: string };
    expect(fatal.code).toBe(ErrorCode.ERR_TIMEOUT);
    expect(fatal.code).not.toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(fatal.message).toContain("SELF_IDENTITY_UNRESOLVED");
    const stateAfterRepoOnly = DiscoverStateSchema.parse(
      JSON.parse(
        readFileSync(path.join(wsRepoOnly.root, ".cache/discover/discover-state.json"), "utf8")
      )
    );
    expect(stateAfterRepoOnly.sources[`gh:${sampleRepo}`]?.consecutiveFailures).toBe(0);
  });

  it("marks terminalDead (archived, disabled, HTTP 410 on repo/primary URL/feed.meta target) as DEAD and prunes cache even when git origin is unresolved", async () => {
    type TerminalVariant =
      | "archived"
      | "disabled"
      | "http410_repo"
      | "http410_gh_url"
      | "feed_meta_410";

    const runThreeRoundCase = async (variant: TerminalVariant): Promise<void> => {
      const ws = new TempWorkspace(`gkd-terminal-dead-${variant}-`);
      tempDirs.push(ws.root);

      const targetRepo = RepoSlugSchema.parse(
        variant === "feed_meta_410"
          ? "sample/feed"
          : `sample/terminal-${variant.replaceAll("_", "-")}`
      );
      const targetSubUrl = `https://raw.githubusercontent.com/${targetRepo}/main/dist/gkd.json5`;
      const metaUrl = `https://raw.githubusercontent.com/${targetRepo}/main/feed.meta.json`;
      const externalUrl = `https://external.example.test/${variant}.json5`;

      const targetBody = makeNeutralSubJson5({
        id: 951,
        name: `Target ${variant}`,
        apps: [
          {
            id: `com.example.target.${variant.replaceAll("_", "")}`,
            groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }]
          }
        ]
      });
      const externalBody = makeNeutralSubJson5({
        id: 952,
        name: `External ${variant}`,
        apps: [
          {
            id: `com.example.ext.${variant.replaceAll("_", "")}`,
            groups: [{ key: 0, name: "Popup", rules: '[text="关闭"]' }]
          }
        ]
      });

      const isGhUrlVariant = variant === "http410_gh_url";
      const isFeedMeta410 = variant === "feed_meta_410";
      await ws.writeConfig(
        makeDefaultDiscoverConfig({
          self: { repo: "" },
          pinned: [
            isGhUrlVariant
              ? { type: "url", id: "gh-raw", url: targetSubUrl }
              : { type: "repo", repo: targetRepo },
            { type: "url", id: "ext", url: externalUrl }
          ]
        })
      );

      let round: 1 | 2 | 3 = 1;
      const mockHttp = new MockSsrfHttp();
      if (isFeedMeta410) {
        mockHttp.on(
          metaUrl,
          JSON.stringify({
            schemaVersion: 1,
            nodeId: `gh:${targetRepo}`,
            kind: "original",
            hop: 0,
            artifactPath: "dist/gkd.json5"
          })
        );
      }
      mockHttp.on(targetSubUrl, (u) => {
        if (round === 2 && (isGhUrlVariant || isFeedMeta410)) {
          throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
        }
        return {
          status: 200,
          finalUrl: u,
          contentType: "application/json",
          etag: '"sub-etag-1"',
          lastModified: "Wed, 01 Dec 2026 00:00:00 GMT",
          body: new TextEncoder().encode(targetBody)
        };
      });
      mockHttp.on(externalUrl, (u) => ({
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        etag: '"ext-etag-1"',
        body: new TextEncoder().encode(externalBody)
      }));

      const mockApi = new MockGitHubApi();
      mockApi.repoMetaImpl = async (repo) => {
        if (round === 2 && repo === targetRepo) {
          if (variant === "http410_repo") {
            throw new IsolatedError(
              ErrorCode.ERR_HTTP_STATUS,
              `GitHub API HTTP 410 Gone for /repos/${repo}`
            );
          }
          return {
            notModified: false,
            meta: {
              fullName: repo,
              archived: variant === "archived",
              disabled: variant === "disabled",
              defaultBranch: "main",
              stars: 12,
              size: 100,
              etag: '"meta-etag-2"'
            }
          };
        }
        return {
          notModified: false,
          meta: {
            fullName: repo,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 12,
            size: 100,
            etag: '"meta-etag-1"'
          }
        };
      };

      const gitIdentity = {
        async getOriginRemoteUrl(): Promise<string | null> {
          if (round === 1) return null;
          if (round === 2) {
            throw new IsolatedError(
              ErrorCode.ERR_TIMEOUT,
              "Git command timed out: git remote get-url origin"
            );
          }
          return "https://github.com/other-user/my-feed.git";
        },
        async getCurrentBranch(signal?: AbortSignal): Promise<string | null> {
          if (round === 3) {
            await delayAbortable(65, signal);
            return "main";
          }
          return "main";
        }
      };

      const deps = ws.makeDeps({
        ssrfHttp: mockHttp,
        githubApi: mockApi,
        gitIdentity
      });

      // Round 1: Warm both target and standalone external URL
      const r1 = await runDiscover(deps);
      expect(r1.output.stats.verifiedCount).toBe(2);
      const warmedTarget = r1.output.sources.find((s) => s.resolvedUrl === targetSubUrl);
      const warmedExternal = r1.output.sources.find((s) => s.resolvedUrl === externalUrl);
      expect(warmedTarget).toBeDefined();
      expect(warmedExternal).toBeDefined();
      if (!warmedTarget || !warmedExternal) return;

      const targetSourceId = warmedTarget.sourceId;
      const targetBlobAbs = path.join(ws.root, warmedTarget.cachedBlobPath);
      const targetFpAbs = path.join(ws.root, warmedTarget.fingerprints.fingerprintIndexPath);
      const extBlobAbs = path.join(ws.root, warmedExternal.cachedBlobPath);
      const extFpAbs = path.join(ws.root, warmedExternal.fingerprints.fingerprintIndexPath);
      expect(existsSync(targetBlobAbs)).toBe(true);
      expect(existsSync(targetFpAbs)).toBe(true);
      expect(r1.state.sources[targetSourceId]?.etag).toBeUndefined();
      expect(r1.state.sources[targetSourceId]?.lastModified).toBeUndefined();
      if (!isGhUrlVariant) {
        expect(r1.state.sources[targetSourceId]?.repoMetaEtag).toBe('"meta-etag-1"');
      }

      // Round 2: No runBudgetMs; git origin throws ERR_TIMEOUT while target confirms terminalDead
      round = 2;
      const r2 = await runDiscover(deps);
      expect(r2.output.stats.verifiedCount).toBe(1);
      expect(r2.output.stats.deadCount).toBe(1);
      expect(r2.output.sources.map((s) => s.sourceId)).toEqual([warmedExternal.sourceId]);

      const deadCand = r2.candidates.items.find((i) => i.sourceId === targetSourceId);
      expect(deadCand?.disposition).toBe("DEAD");
      const expectedReasonCode =
        variant === "archived"
          ? ErrorCode.ERR_REPO_ARCHIVED
          : variant === "disabled"
            ? ErrorCode.ERR_REPO_DISABLED
            : ErrorCode.ERR_HTTP_STATUS;
      expect(deadCand?.reasonCode).toBe(expectedReasonCode);

      const stateAfterR2 = r2.state.sources[targetSourceId];
      expect(stateAfterR2).toBeDefined();
      expect(stateAfterR2?.consecutiveFailures).toBe(1);
      expect(stateAfterR2?.lastCachedBlobPath).toBeUndefined();
      expect(stateAfterR2?.lastRawFileSha256).toBeUndefined();
      expect(stateAfterR2?.lastFingerprintIndexPath).toBeUndefined();
      expect(stateAfterR2?.lastLivenessStatus).toBeUndefined();
      expect(stateAfterR2?.lastResolvedUrl).toBeUndefined();
      expect(stateAfterR2?.locateLevel).toBeUndefined();
      expect(stateAfterR2?.etag).toBeUndefined();
      expect(stateAfterR2?.lastModified).toBeUndefined();
      expect(stateAfterR2?.repoMetaEtag).toBeUndefined();
      expect(stateAfterR2?.lastVerifiedSummary).toBeUndefined();
      // Lightweight observation history preserved
      expect(stateAfterR2?.lastRawVersion).toBe(1);
      expect(stateAfterR2?.lastContentHash).toBeDefined();
      expect(stateAfterR2?.lastMetadataHash).toBeDefined();
      if (variant === "archived") {
        expect(stateAfterR2?.lastRepoMeta?.archived).toBe(true);
      } else if (variant === "disabled") {
        expect(stateAfterR2?.lastRepoMeta?.disabled).toBe(true);
      }

      // Post-save GC must have reclaimed both the dead source's blob and fingerprintIndex
      expect(existsSync(targetBlobAbs)).toBe(false);
      expect(existsSync(targetFpAbs)).toBe(false);
      expect(existsSync(extBlobAbs)).toBe(true);
      expect(existsSync(extFpAbs)).toBe(true);

      // Round 3: budget aborts both sources -> whole-round ERR_ZERO_ALIVE_FUSE protects prior output (never resurrects DEAD)
      round = 3;
      await expect(runDiscover(deps, { runBudgetMs: 15 })).rejects.toMatchObject({
        code: ErrorCode.ERR_ZERO_ALIVE_FUSE
      });
    };

    await runThreeRoundCase("archived");
    await runThreeRoundCase("disabled");
    await runThreeRoundCase("http410_repo");
    await runThreeRoundCase("http410_gh_url");
    await runThreeRoundCase("feed_meta_410");
  });

  it("clears invalidated verified-artifact cache and prevents Round-3 DEGRADED_CACHED resurrection across transient/early-exit/budget-abort relocation failures", async () => {
    type ControlVariant =
      | "readme_503"
      | "feed_meta_410"
      | "feed_meta_target_404"
      | "mid_relocation_budget_abort";

    const runInvalidationControl = async (variant: ControlVariant): Promise<void> => {
      const ws = new TempWorkspace(`gkd-invalidated-410-${variant}-`);
      tempDirs.push(ws.root);

      const targetRepo = RepoSlugSchema.parse("sample/feed");
      const targetSubUrl = `https://raw.githubusercontent.com/${targetRepo}/main/dist/gkd.json5`;
      const metaUrl = `https://raw.githubusercontent.com/${targetRepo}/main/feed.meta.json`;
      const readmeUrl = `https://raw.githubusercontent.com/${targetRepo}/main/README.md`;
      const missingRelocatedUrl = `https://raw.githubusercontent.com/${targetRepo}/main/dist/relocated-missing.json5`;
      const externalUrl = `https://external.example.test/control-${variant}.json5`;

      const targetBody = makeNeutralSubJson5({
        id: 975,
        name: `Invalidated Control ${variant}`,
        apps: [
          {
            id: `com.example.control.${variant.replaceAll("_", "")}`,
            groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }]
          }
        ]
      });
      const externalBody = makeNeutralSubJson5({
        id: 976,
        name: `External Control ${variant}`,
        apps: [
          {
            id: `com.example.controlext.${variant.replaceAll("_", "")}`,
            groups: [{ key: 0, name: "Popup", rules: '[text="关闭"]' }]
          }
        ]
      });

      await ws.writeConfig(
        makeDefaultDiscoverConfig({
          self: { repo: "" },
          pinned: [
            { type: "repo", repo: targetRepo },
            { type: "url", id: "ext", url: externalUrl }
          ]
        })
      );

      let round: 1 | 2 | 3 = 1;
      const mockHttp = new MockSsrfHttp();
      mockHttp.on(targetSubUrl, (u) => {
        if (round === 2) {
          throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
        }
        return {
          status: 200,
          finalUrl: u,
          contentType: "application/json",
          etag: '"sub-etag-1"',
          lastModified: "Wed, 01 Dec 2026 00:00:00 GMT",
          body: new TextEncoder().encode(targetBody)
        };
      });
      mockHttp.on(metaUrl, async (u, options) => {
        if (round === 2) {
          if (variant === "feed_meta_410") {
            throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
          }
          if (variant === "feed_meta_target_404") {
            return {
              status: 200,
              finalUrl: u,
              contentType: "application/json",
              body: new TextEncoder().encode(
                JSON.stringify({
                  schemaVersion: 1,
                  nodeId: `gh:${targetRepo}`,
                  kind: "original",
                  hop: 0,
                  artifactPath: "dist/relocated-missing.json5"
                })
              )
            };
          }
          if (variant === "mid_relocation_budget_abort") {
            await delayAbortable(120, options.signal);
          }
        }
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
      });
      mockHttp.on(missingRelocatedUrl, (u) => {
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
      });
      mockHttp.on(readmeUrl, (u) => {
        if (round === 2 && variant === "readme_503") {
          throw new IsolatedError(
            ErrorCode.ERR_HTTP_STATUS,
            `HTTP 503 Service Unavailable for ${u}`
          );
        }
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
      });
      mockHttp.on(externalUrl, (u) => ({
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        etag: '"ext-etag-1"',
        body: new TextEncoder().encode(externalBody)
      }));

      const mockApi = new MockGitHubApi();
      mockApi.repoMetaImpl = async (repo) => ({
        notModified: false,
        meta: {
          fullName: repo,
          archived: false,
          disabled: false,
          defaultBranch: "main",
          stars: 12,
          size: 100,
          etag: round === 2 ? '"meta-etag-2"' : '"meta-etag-1"'
        }
      });

      const gitIdentity = {
        async getOriginRemoteUrl(): Promise<string | null> {
          if (round === 1) return null;
          if (round === 2 && variant !== "mid_relocation_budget_abort") {
            throw new IsolatedError(
              ErrorCode.ERR_TIMEOUT,
              "Git command timed out: git remote get-url origin"
            );
          }
          return "https://github.com/other-user/my-feed.git";
        },
        async getCurrentBranch(signal?: AbortSignal): Promise<string | null> {
          if (round === 3) {
            await delayAbortable(65, signal);
            return "main";
          }
          return "main";
        }
      };

      const deps = ws.makeDeps({
        ssrfHttp: mockHttp,
        githubApi: mockApi,
        gitIdentity
      });

      // Round 1: Warm both sample/feed and standalone external URL
      const r1 = await runDiscover(deps);
      expect(r1.output.stats.verifiedCount).toBe(2);
      const warmedTarget = r1.output.sources.find((s) => s.resolvedUrl === targetSubUrl);
      const warmedExternal = r1.output.sources.find((s) => s.resolvedUrl === externalUrl);
      expect(warmedTarget).toBeDefined();
      expect(warmedExternal).toBeDefined();
      if (!warmedTarget || !warmedExternal) return;

      const targetSourceId = warmedTarget.sourceId;
      const targetBlobAbs = path.join(ws.root, warmedTarget.cachedBlobPath);
      const targetFpAbs = path.join(ws.root, warmedTarget.fingerprints.fingerprintIndexPath);
      const extBlobAbs = path.join(ws.root, warmedExternal.cachedBlobPath);
      const extFpAbs = path.join(ws.root, warmedExternal.fingerprints.fingerprintIndexPath);
      expect(existsSync(targetBlobAbs)).toBe(true);
      expect(existsSync(targetFpAbs)).toBe(true);
      expect(r1.state.sources[targetSourceId]?.lastVerifiedSummary).toBeDefined();

      // Round 2: Verified dist/gkd.json5 returns HTTP 410, followed by non-terminal relocation failure
      round = 2;
      const r2 =
        variant === "mid_relocation_budget_abort"
          ? await runDiscover(deps, { runBudgetMs: 40 })
          : await runDiscover(deps);
      expect(r2.output.stats.verifiedCount).toBe(1);
      expect(r2.output.stats.deadCount).toBe(0);
      expect(r2.output.sources.map((s) => s.sourceId)).toEqual([warmedExternal.sourceId]);

      const r2Cand = r2.candidates.items.find((i) => i.sourceId === targetSourceId);
      expect(r2Cand?.disposition).toBe("PROBE_ERROR");
      const expectedReasonCode =
        variant === "readme_503"
          ? ErrorCode.ERR_LOCATE_FAILED
          : variant === "mid_relocation_budget_abort"
            ? ErrorCode.BUDGET_EXHAUSTED
            : ErrorCode.ERR_HTTP_STATUS;
      expect(r2Cand?.reasonCode).toBe(expectedReasonCode);

      const stateAfterR2 = r2.state.sources[targetSourceId];
      expect(stateAfterR2).toBeDefined();
      expect(stateAfterR2?.consecutiveFailures).toBe(0);
      expect(stateAfterR2?.lastCachedBlobPath).toBeUndefined();
      expect(stateAfterR2?.lastRawFileSha256).toBeUndefined();
      expect(stateAfterR2?.lastFingerprintIndexPath).toBeUndefined();
      expect(stateAfterR2?.lastLivenessStatus).toBeUndefined();
      expect(stateAfterR2?.lastResolvedUrl).toBeUndefined();
      expect(stateAfterR2?.locateLevel).toBeUndefined();
      expect(stateAfterR2?.etag).toBeUndefined();
      expect(stateAfterR2?.lastModified).toBeUndefined();
      expect(stateAfterR2?.lastVerifiedSummary).toBeUndefined();
      // Lightweight observation history preserved for non-accepted entries
      expect(stateAfterR2?.lastRawVersion).toBe(1);
      expect(stateAfterR2?.lastContentHash).toBeDefined();
      expect(stateAfterR2?.lastMetadataHash).toBeDefined();

      // Post-save GC must have deleted both the invalidated blob and fingerprintIndex
      expect(existsSync(targetBlobAbs)).toBe(false);
      expect(existsSync(targetFpAbs)).toBe(false);
      expect(existsSync(extBlobAbs)).toBe(true);
      expect(existsSync(extFpAbs)).toBe(true);

      // Round 3: budget aborts -> whole-round ERR_ZERO_ALIVE_FUSE (zero DEGRADED_CACHED resurrection)
      round = 3;
      await expect(runDiscover(deps, { runBudgetMs: 15 })).rejects.toMatchObject({
        code: ErrorCode.ERR_ZERO_ALIVE_FUSE
      });
    };

    await runInvalidationControl("readme_503");
    await runInvalidationControl("feed_meta_410");
    await runInvalidationControl("feed_meta_target_404");
    await runInvalidationControl("mid_relocation_budget_abort");
  });

  it("relocates successfully when a previously verified repo artifact returns HTTP 410 and a valid replacement exists at Level 1 or Level 2", async () => {
    const runRelocationCase = async (targetLevel: "feed_meta" | "level2_dist"): Promise<void> => {
      const ws = new TempWorkspace(`gkd-relocate-410-${targetLevel}-`);
      tempDirs.push(ws.root);

      const repo = RepoSlugSchema.parse(`sample/relocate-${targetLevel.replaceAll("_", "-")}`);
      const oldUrl = `https://raw.githubusercontent.com/${repo}/main/dist/gkd.json5`;
      const metaUrl = `https://raw.githubusercontent.com/${repo}/main/feed.meta.json`;
      const newUrl =
        targetLevel === "feed_meta"
          ? `https://raw.githubusercontent.com/${repo}/main/dist/relocated.json5`
          : `https://raw.githubusercontent.com/${repo}/main/dist/custom_gkd.json5`;

      const oldBody = makeNeutralSubJson5({
        id: 981,
        name: "Old Artifact",
        apps: [
          {
            id: "com.example.relocate.old",
            groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }]
          }
        ]
      });
      const newBody = makeNeutralSubJson5({
        id: 982,
        name: "Relocated Artifact",
        apps: [
          {
            id: "com.example.relocate.new",
            groups: [{ key: 0, name: "Splash", rules: '[text="关闭广告"]' }]
          }
        ]
      });

      await ws.writeConfig(
        makeDefaultDiscoverConfig({
          pinned: [{ type: "repo", repo }]
        })
      );

      let round: 1 | 2 = 1;
      const mockHttp = new MockSsrfHttp();
      mockHttp.on(oldUrl, (u) => {
        if (round === 2) {
          throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
        }
        return {
          status: 200,
          finalUrl: u,
          contentType: "application/json",
          etag: '"old-etag-1"',
          body: new TextEncoder().encode(oldBody)
        };
      });
      if (targetLevel === "feed_meta") {
        mockHttp.on(metaUrl, (u) => {
          if (round === 1) {
            throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
          }
          return {
            status: 200,
            finalUrl: u,
            contentType: "application/json",
            body: new TextEncoder().encode(
              JSON.stringify({
                schemaVersion: 1,
                nodeId: `gh:${repo}`,
                kind: "original",
                hop: 0,
                artifactPath: "dist/relocated.json5"
              })
            )
          };
        });
      }
      mockHttp.on(newUrl, (u) => {
        if (round === 1) {
          throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
        }
        return {
          status: 200,
          finalUrl: u,
          contentType: "application/json",
          etag: '"new-etag-2"',
          body: new TextEncoder().encode(newBody)
        };
      });

      const mockApi = new MockGitHubApi();
      mockApi.contentsImpl = async (r, dirPath) => {
        if (round === 2 && targetLevel === "level2_dist" && r === repo && dirPath === "dist") {
          return [
            {
              name: "custom_gkd.json5",
              path: "dist/custom_gkd.json5",
              type: "file",
              size: newBody.length,
              downloadUrl: newUrl
            }
          ];
        }
        return [];
      };

      const deps = ws.makeDeps({ ssrfHttp: mockHttp, githubApi: mockApi });

      // Round 1: verify original dist/gkd.json5
      const r1 = await runDiscover(deps);
      expect(r1.output.stats.verifiedCount).toBe(1);
      expect(r1.output.stats.deadCount).toBe(0);
      expect(r1.output.sources[0]?.resolvedUrl).toBe(oldUrl);

      // Round 2: dist/gkd.json5 returns HTTP 410, replacement exists at Level 1 or Level 2
      round = 2;
      const r2 = await runDiscover(deps);
      expect(r2.output.stats.verifiedCount).toBe(1);
      expect(r2.output.stats.deadCount).toBe(0);
      expect(r2.output.sources[0]?.resolvedUrl).toBe(newUrl);
      expect(r2.output.sources[0]?.liveness.status).toBe("ALIVE");
      expect(r2.output.sources[0]?.locateLevel).toBe(targetLevel === "feed_meta" ? 1 : 2);
      expect(r2.candidates.items.find((i) => i.sourceId === `gh:${repo}`)?.disposition).toBe(
        "INCLUDED"
      );
    };

    await runRelocationCase("feed_meta");
    await runRelocationCase("level2_dist");
  });

  it("does not falsely mark a repo terminalDead when an unverified speculative probe path returns HTTP 410", async () => {
    // Case A: Cached repo verified at Level 2 (dist/custom_gkd.json5); Round 2 returns 404 on verified path
    // while speculative Level 1b (dist/gkd.json5) and Level 3 (gh-pages/gkd.json5) return HTTP 410.
    const wsCached = new TempWorkspace("gkd-speculative-410-cached-");
    tempDirs.push(wsCached.root);

    const cachedRepo = RepoSlugSchema.parse("sample/spec-cached");
    const verifiedCustomUrl = `https://raw.githubusercontent.com/${cachedRepo}/main/dist/custom_gkd.json5`;
    const specStdUrl = `https://raw.githubusercontent.com/${cachedRepo}/main/dist/gkd.json5`;
    const specGhPagesUrl = `https://raw.githubusercontent.com/${cachedRepo}/gh-pages/gkd.json5`;
    const healthyUrl = "https://external.example.test/spec-healthy.json5";

    const customBody = makeNeutralSubJson5({
      id: 991,
      name: "Custom Level2 Sub",
      apps: [
        {
          id: "com.example.spec.cached",
          groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }]
        }
      ]
    });
    const healthyBody = makeNeutralSubJson5({
      id: 992,
      name: "Healthy Spec Sub",
      apps: [
        {
          id: "com.example.spec.healthy",
          groups: [{ key: 0, name: "Popup", rules: '[text="关闭"]' }]
        }
      ]
    });

    await wsCached.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: cachedRepo },
          { type: "url", id: "ok", url: healthyUrl }
        ]
      })
    );

    let round: 1 | 2 = 1;
    const cachedHttp = new MockSsrfHttp();
    cachedHttp.on(verifiedCustomUrl, (u) => {
      if (round === 2) {
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
      }
      return {
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        body: new TextEncoder().encode(customBody)
      };
    });
    cachedHttp.on(specStdUrl, (u) => {
      if (round === 2) {
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
      }
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
    });
    cachedHttp.on(specGhPagesUrl, (u) => {
      if (round === 2) {
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
      }
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${u}`);
    });
    cachedHttp.on(healthyUrl, healthyBody);

    const cachedApi = new MockGitHubApi();
    cachedApi.contentsImpl = async (r, dirPath) => {
      if (round === 1 && r === cachedRepo && dirPath === "dist") {
        return [
          {
            name: "custom_gkd.json5",
            path: "dist/custom_gkd.json5",
            type: "file",
            size: customBody.length,
            downloadUrl: verifiedCustomUrl
          }
        ];
      }
      return [];
    };

    const cachedDeps = wsCached.makeDeps({ ssrfHttp: cachedHttp, githubApi: cachedApi });
    const r1 = await runDiscover(cachedDeps);
    expect(r1.output.stats.verifiedCount).toBe(2);
    const warmedCached = r1.output.sources.find((s) => s.sourceId === `gh:${cachedRepo}`);
    expect(warmedCached?.resolvedUrl).toBe(verifiedCustomUrl);

    round = 2;
    const r2 = await runDiscover(cachedDeps);
    expect(r2.output.stats.deadCount).toBe(0);
    expect(r2.output.stats.verifiedCount).toBe(1);
    expect(r2.output.stats.degradedCachedCount).toBe(0);
    expect(r2.candidates.items.find((i) => i.sourceId === `gh:${cachedRepo}`)?.disposition).toBe(
      "PROBE_ERROR"
    );
    expect(r2.state.sources[`gh:${cachedRepo}`]?.consecutiveFailures).toBe(1);
    expect(r2.state.sources[`gh:${cachedRepo}`]?.lastVerifiedSummary).toBeUndefined();

    // Case B: Fresh uncached repos where speculative probe paths (dist/gkd.json5, gh-pages, or feed.meta.json)
    // return HTTP 410 must fail as non-terminal PROBE_ERROR rather than DEAD.
    const wsFresh = new TempWorkspace("gkd-speculative-410-fresh-");
    tempDirs.push(wsFresh.root);

    const freshRepoStd = RepoSlugSchema.parse("sample/spec-fresh-std");
    const freshRepoMeta = RepoSlugSchema.parse("sample/spec-fresh-meta");
    await wsFresh.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: freshRepoStd },
          { type: "repo", repo: freshRepoMeta },
          { type: "url", id: "ok", url: healthyUrl }
        ]
      })
    );

    const freshHttp = new MockSsrfHttp();
    freshHttp.on(`https://raw.githubusercontent.com/${freshRepoStd}/main/dist/gkd.json5`, (u) => {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
    });
    freshHttp.on(`https://raw.githubusercontent.com/${freshRepoStd}/gh-pages/gkd.json5`, (u) => {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
    });
    freshHttp.on(`https://raw.githubusercontent.com/${freshRepoMeta}/main/feed.meta.json`, (u) => {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 410 Gone for ${u}`);
    });
    freshHttp.on(healthyUrl, healthyBody);

    const freshRes = await runDiscover(
      wsFresh.makeDeps({ ssrfHttp: freshHttp, githubApi: new MockGitHubApi() })
    );
    expect(freshRes.output.stats.verifiedCount).toBe(1);
    expect(freshRes.output.stats.deadCount).toBe(0);
    expect(
      freshRes.candidates.items.find((i) => i.sourceId === `gh:${freshRepoStd}`)?.disposition
    ).toBe("PROBE_ERROR");
    expect(
      freshRes.candidates.items.find((i) => i.sourceId === `gh:${freshRepoMeta}`)?.disposition
    ).toBe("PROBE_ERROR");
  });

  it("enforces defense-in-depth guard refusing DEGRADED_CACHED when prior state carries archived, disabled, or DEAD despite intact cache", async () => {
    const runPersistedStateGuardCase = async (flag: "archived" | "disabled"): Promise<void> => {
      const ws = new TempWorkspace(`gkd-defense-guard-${flag}-`);
      tempDirs.push(ws.root);

      const guardedRepo = RepoSlugSchema.parse(`sample/guarded-${flag}`);
      const guardedUrl = `https://raw.githubusercontent.com/${guardedRepo}/main/dist/gkd.json5`;
      const healthyUrl = `https://external.example.test/guard-${flag}.json5`;

      const guardedBody = makeNeutralSubJson5({
        id: 961,
        name: `Guarded ${flag}`,
        apps: [
          {
            id: `com.example.guard.${flag}`,
            groups: [{ key: 0, name: "Splash", rules: '[text="跳过"]' }]
          }
        ]
      });
      const healthyBody = makeNeutralSubJson5({
        id: 962,
        name: `Healthy ${flag}`,
        apps: [
          {
            id: `com.example.healthy.${flag}`,
            groups: [{ key: 0, name: "Popup", rules: '[text="关闭"]' }]
          }
        ]
      });

      await ws.writeConfig(
        makeDefaultDiscoverConfig({
          self: { repo: "" },
          pinned: [
            { type: "repo", repo: guardedRepo },
            { type: "url", id: "ext", url: healthyUrl }
          ]
        })
      );

      let mode: "warm" | "budget_branch" | "transient_503" = "warm";
      const mockHttp = new MockSsrfHttp();
      mockHttp.on(guardedUrl, guardedBody);
      mockHttp.on(healthyUrl, healthyBody);

      const mockApi = new MockGitHubApi();
      mockApi.repoMetaImpl = async (repo) => {
        if (mode === "transient_503" && repo === guardedRepo) {
          throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, "GitHub API HTTP 503");
        }
        return {
          notModified: false,
          meta: {
            fullName: repo,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 10,
            size: 100,
            etag: '"meta-guard-1"'
          }
        };
      };

      const gitIdentity = {
        async getOriginRemoteUrl(): Promise<string | null> {
          return "https://github.com/other-user/my-feed.git";
        },
        async getCurrentBranch(signal?: AbortSignal): Promise<string | null> {
          if (mode === "budget_branch") {
            await delayAbortable(65, signal);
          }
          return "main";
        }
      };

      const deps = ws.makeDeps({ ssrfHttp: mockHttp, githubApi: mockApi, gitIdentity });

      // Round 1: Warm both sources so valid blobs and summaries exist on disk
      const warm = await runDiscover(deps);
      expect(warm.output.stats.verifiedCount).toBe(2);
      const guardedSourceId = `gh:${guardedRepo}`;
      const healthySourceId = warm.output.sources.find(
        (s) => s.resolvedUrl === healthyUrl
      )?.sourceId;
      expect(healthySourceId).toBeDefined();

      // Inject lastRepoMeta.archived/disabled = true into persisted state WHILE keeping intact cache pointers
      const statePath = path.join(ws.root, ".cache/discover/discover-state.json");
      const mutateStateWithFlag = async (): Promise<void> => {
        const persisted = DiscoverStateSchema.parse(JSON.parse(readFileSync(statePath, "utf8")));
        const entry = persisted.sources[guardedSourceId];
        expect(entry?.lastCachedBlobPath).toBeDefined();
        expect(entry?.lastVerifiedSummary).toBeDefined();
        if (!entry?.lastRepoMeta) {
          throw new Error("Expected warmed repo state with lastRepoMeta");
        }
        persisted.sources[guardedSourceId] = {
          ...entry,
          lastRepoMeta: {
            ...entry.lastRepoMeta,
            archived: flag === "archived",
            disabled: flag === "disabled"
          }
        };
        await writeFileAtomic(statePath, JSON.stringify(persisted, null, 2));
      };

      // Case 1: Budget exhausted before probing -> whole-round ERR_ZERO_ALIVE_FUSE (never degrades to DEGRADED_CACHED)
      await mutateStateWithFlag();
      mode = "budget_branch";
      await expect(runDiscover(deps, { runBudgetMs: 15 })).rejects.toMatchObject({
        code: ErrorCode.ERR_ZERO_ALIVE_FUSE
      });

      // Case 2: Transient 503 probe failure without runBudgetMs -> healthy source stays ALIVE, failed repo skipped
      await mutateStateWithFlag();
      mode = "transient_503";
      const transientRes = await runDiscover(deps);
      expect(transientRes.output.sources.map((s) => s.sourceId)).toEqual([healthySourceId]);
      expect(transientRes.output.stats.degradedCachedCount).toBe(0);
      expect(transientRes.output.sources.map((s) => s.sourceId)).not.toContain(guardedSourceId);
    };

    await runPersistedStateGuardCase("archived");
    await runPersistedStateGuardCase("disabled");

    // Direct verifyAndRankOutcomes check: failed outcomes NEVER produce DEGRADED_CACHED regardless of prior state
    for (const guardKind of ["archived", "disabled", "max_failures"] as const) {
      const ws = new TempWorkspace(`gkd-direct-verify-guard-${guardKind}-`);
      tempDirs.push(ws.root);
      const repo = RepoSlugSchema.parse("sample/direct-guard");
      const repoSourceId = `gh:${repo}` as const;
      const healthyUrl = "https://external.example.test/direct-healthy.json5";
      const cfg = makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo },
          { type: "url", id: "ok", url: healthyUrl }
        ]
      });
      await ws.writeConfig(cfg);
      const deps = ws.makeDeps();
      const loadedCfg = await deps.stateStore.loadConfig();

      const repoSubText = makeNeutralSubJson5({
        id: 971,
        name: "Repo Sub",
        apps: [{ id: "com.example.r", groups: [{ key: 0, name: "R", rules: '[text="跳过"]' }] }]
      });
      const repoRawBytes = new TextEncoder().encode(repoSubText);
      const repoSha = sha256Hex(repoRawBytes);
      const repoNorm = extractNormalizedSubscription(repoSubText, loadedCfg.limits.maxJsonDepth);
      const repoBlobPath = await deps.blobStore.writeBlob(repoRawBytes, repoSha);
      const repoFpPath = await deps.blobStore.writeFingerprintIndex({
        schemaVersion: 1,
        contentHash: repoNorm.contentHash,
        appIds: [...repoNorm.appIds],
        ruleFingerprints: [...repoNorm.ruleFingerprints],
        globalFingerprints: [...repoNorm.globalFingerprints]
      });

      const okSubText = makeNeutralSubJson5({
        id: 972,
        name: "Healthy Sub",
        apps: [{ id: "com.example.ok", groups: [{ key: 0, name: "O", rules: '[text="关闭"]' }] }]
      });
      const okRawBytes = new TextEncoder().encode(okSubText);
      const okSha = sha256Hex(okRawBytes);
      const okNorm = extractNormalizedSubscription(okSubText, loadedCfg.limits.maxJsonDepth);

      const priorEntry = {
        sourceId: repoSourceId,
        tier: "pinned" as const,
        repo,
        lastRepoMeta: {
          archived: guardKind === "archived",
          disabled: guardKind === "disabled",
          defaultBranch: "main",
          stars: 5
        },
        lastResolvedUrl: `https://raw.githubusercontent.com/${repo}/main/dist/gkd.json5`,
        locateLevel: 1 as const,
        lastSubstantiveChangeAt: null,
        emptyBumpStreak: 0,
        consecutiveFailures:
          guardKind === "max_failures" ? loadedCfg.limits.maxConsecutiveFailures : 0,
        lastLivenessStatus: "ALIVE" as const,
        lastCachedBlobPath: repoBlobPath,
        lastRawFileSha256: repoSha,
        lastFingerprintIndexPath: repoFpPath,
        lastVerifiedSummary: {
          tier: "pinned" as const,
          kind: "original" as const,
          repo,
          defaultBranch: "main",
          resolvedUrl: `https://raw.githubusercontent.com/${repo}/main/dist/gkd.json5`,
          mirrorUrls: [],
          locateLevel: 1 as const,
          byteSize: repoRawBytes.byteLength,
          subscriptionMeta: repoNorm.meta,
          contentHash: repoNorm.contentHash,
          metadataHash: repoNorm.metadataHash,
          totalRuleCount: repoNorm.meta.validRuleCount,
          federation: {
            hasFeedMeta: false,
            hop: 0,
            upstreams: [],
            cycleWarning: false
          }
        }
      };

      const result = await verifyAndRankOutcomes({
        outcomes: [
          {
            kind: "failed",
            candidate: {
              sourceId: repoSourceId,
              tier: "pinned",
              mode: "repo",
              repo,
              mirrorUrls: [],
              keepIfRedundant: false,
              isApprovedDiscovered: false,
              isCarryOver: false,
              pinnedOrder: 0
            },
            error: new IsolatedError(
              guardKind === "max_failures" ? ErrorCode.BUDGET_EXHAUSTED : ErrorCode.ERR_HTTP_STATUS,
              guardKind === "max_failures" ? "Budget exhausted" : "HTTP 503"
            ),
            terminalDead: false,
            budgetExhausted: guardKind === "max_failures",
            warnings: [],
            rateLimitedFallback: false
          },
          {
            kind: "fetched",
            candidate: {
              sourceId: `url:${sha256Hex(healthyUrl).slice(0, 16)}` as typeof repoSourceId,
              tier: "pinned",
              mode: "url",
              primaryUrl: healthyUrl,
              mirrorUrls: [],
              keepIfRedundant: false,
              isApprovedDiscovered: false,
              isCarryOver: false,
              pinnedOrder: 1
            },
            resolvedUrl: healthyUrl,
            mirrorUrls: [],
            locateLevel: 0,
            rawBytes: okRawBytes,
            rawFileSha256: okSha,
            normalized: okNorm,
            federation: {
              hasFeedMeta: false,
              hop: 0,
              upstreams: [],
              cycleWarning: false
            },
            sourceKind: "original",
            warnings: [],
            rateLimitedFallback: false
          }
        ],
        preSkippedItems: [],
        config: loadedCfg,
        selfIdentity: {
          resolvedRepo: "other-user/my-feed",
          isOfflineIdentity: false,
          identityStatus: "resolved",
          resolvedNodeId: "gh:other-user/my-feed"
        },
        state: {
          schemaVersion: 1,
          lastVerifiedSourceIds: [repoSourceId],
          seedCache: {},
          sources: {
            [repoSourceId]: priorEntry
          }
        },
        prevState: null,
        prevVerifiedSources: null,
        deps,
        nowIso: deps.clock.nowIso(),
        nowMs: deps.clock.now().getTime(),
        initialPartialRun: false,
        runBudgetExhausted: guardKind === "max_failures",
        initialWarnings: []
      });

      expect(result.output.stats.verifiedCount).toBe(1);
      expect(result.output.stats.degradedCachedCount).toBe(0);
      expect(result.output.sources.map((s) => s.sourceId)).not.toContain(repoSourceId);
    }

    // Unit check for status === "DEAD" defense-in-depth helper
    expect(
      isPriorStateTerminallyDead({
        sourceId: "gh:sample/dead",
        tier: "pinned",
        lastSubstantiveChangeAt: null,
        emptyBumpStreak: 0,
        consecutiveFailures: 0,
        status: "DEAD"
      } as Parameters<typeof isPriorStateTerminallyDead>[0])
    ).toBe(true);
    expect(
      isPriorStateTerminallyDead({
        sourceId: "gh:sample/dead",
        tier: "pinned",
        lastSubstantiveChangeAt: null,
        emptyBumpStreak: 0,
        consecutiveFailures: 0,
        lastLivenessStatus: "DEAD"
      } as unknown as Parameters<typeof isPriorStateTerminallyDead>[0])
    ).toBe(true);
  });
});
