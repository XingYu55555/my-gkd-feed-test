import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client, type Dispatcher } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { UndiciSsrfHttpAdapter } from "../../src/adapters/http/index.js";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import {
  createAggregateDeps,
  createAuditDeps,
  createDiscoverDeps
} from "../../src/composition/container.js";
import {
  ErrorCode,
  ExitCode,
  FatalError,
  type GitHubApiPort,
  GkdSubscriptionOutputSchema,
  IsolatedError
} from "../../src/contracts/index.js";
import { runAggregate } from "../../src/stages/aggregate/run-aggregate.js";
import { runAudit } from "../../src/stages/audit/run-audit.js";
import { runDiscover } from "../../src/stages/discover/run-discover.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-multi-round-"));
  tempDirs.push(dir);
  return dir;
}

function createLoopbackDispatcher(port: number): {
  dispatcher: Dispatcher;
  close: () => Promise<void>;
} {
  const origin = `http://127.0.0.1:${port}`;
  const client = new Client(origin);
  const dispatcher = {
    dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
      return client.dispatch({ ...opts, origin }, handler);
    },
    async close() {
      await client.close();
    },
    async destroy() {
      await client.destroy();
    }
  } as unknown as Dispatcher;
  return {
    dispatcher,
    close: async () => {
      await client.close();
    }
  };
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe("E2E Multi-Round Cache, Transient Failure, Recovery, Archive & Budget Resilience", () => {
  it("preserves version stability and degradation contracts across 5 full-pipeline rounds", async () => {
    const ws = makeTempDir();

    const subA = JSON.stringify({
      id: 4101,
      name: "Feed A",
      version: 1,
      apps: [
        {
          id: "com.example.alpha",
          name: "Alpha",
          groups: [
            {
              key: 0,
              name: "开屏广告",
              activityIds: ".MainActivity",
              rules: [{ key: 1, matches: '[text="跳过"]' }]
            }
          ]
        }
      ]
    });

    const subBv1 = JSON.stringify({
      id: 4102,
      name: "Feed B",
      version: 1,
      apps: [
        {
          id: "com.example.beta",
          name: "Beta",
          groups: [
            {
              key: 0,
              name: "弹窗广告",
              activityIds: ".HomeActivity",
              rules: [{ key: 1, matches: '[text="关闭广告"]' }]
            }
          ]
        }
      ]
    });

    const subBv2 = JSON.stringify({
      id: 4102,
      name: "Feed B",
      version: 2,
      apps: [
        {
          id: "com.example.beta",
          name: "Beta",
          groups: [
            {
              key: 0,
              name: "弹窗广告",
              activityIds: ".HomeActivity",
              rules: [
                { key: 1, matches: '[text="关闭广告"]' },
                { key: 2, matches: '[text="跳过广告"]' }
              ]
            }
          ]
        }
      ]
    });

    let modeA: "ok" | "slow" = "ok";
    let modeB: "v1" | "503" | "v2" = "v1";
    let archivedB = false;

    const etagA = '"a-v1"';
    const sourceARequests: Array<{ ifNoneMatch: string | undefined; status: number }> = [];
    const server = http.createServer((req, res) => {
      if (
        req.url === "/owner-a/repo-a/main/feed.meta.json" ||
        req.url === "/owner-b/repo-b/main/feed.meta.json"
      ) {
        res.writeHead(404);
        res.end("not found");
        return;
      }

      if (req.url === "/owner-a/repo-a/main/dist/gkd.json5") {
        const ifNoneMatch =
          typeof req.headers["if-none-match"] === "string"
            ? req.headers["if-none-match"]
            : undefined;
        if (modeA === "slow") {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              sourceARequests.push({ ifNoneMatch, status: 200 });
              res.writeHead(200, { "content-type": "application/json", etag: etagA });
              res.end(subA);
            }
          }, 250);
          req.on("close", () => clearTimeout(timer));
          return;
        }
        if (ifNoneMatch === etagA) {
          sourceARequests.push({ ifNoneMatch, status: 304 });
          res.writeHead(304, { etag: etagA });
          res.end();
          return;
        }
        sourceARequests.push({ ifNoneMatch, status: 200 });
        res.writeHead(200, { "content-type": "application/json", etag: etagA });
        res.end(subA);
        return;
      }

      if (req.url === "/owner-b/repo-b/main/dist/gkd.json5") {
        if (modeB === "503") {
          res.writeHead(503);
          res.end("temporarily unavailable");
          return;
        }
        const body = modeB === "v1" ? subBv1 : subBv2;
        res.writeHead(200, { "content-type": "application/json", etag: `"b-${modeB}"` });
        res.end(body);
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const { dispatcher, close: closeDispatcher } = createLoopbackDispatcher(addr.port);
    const ssrfHttp = new UndiciSsrfHttpAdapter({ dispatcher });

    const fakeGitHubApi: GitHubApiPort = {
      hasToken: () => true,
      getRateLimit: () => ({
        remaining: 4000,
        resetAtEpochSec: Math.floor(Date.now() / 1000) + 3600
      }),
      searchRepositories: async () => [],
      getRepoMeta: async (repo) => {
        if (repo === "owner-a/repo-a") {
          return {
            notModified: false,
            meta: {
              fullName: "owner-a/repo-a",
              archived: false,
              disabled: false,
              defaultBranch: "main",
              stars: 50,
              size: 100
            }
          };
        }
        if (repo === "owner-b/repo-b") {
          return {
            notModified: false,
            meta: {
              fullName: "owner-b/repo-b",
              archived: archivedB,
              disabled: false,
              defaultBranch: "main",
              stars: 30,
              size: 100
            }
          };
        }
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${repo}`);
      },
      listContents: async () => [],
      getLatestReleaseAssets: async () => []
    };

    try {
      await writeFileAtomic(
        path.join(ws, "config/sources.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            self: { repo: "alice-test/multi-round-feed" },
            pinned: [
              { type: "repo", repo: "owner-a/repo-a" },
              { type: "repo", repo: "owner-b/repo-b" }
            ],
            seeds: [],
            discover: {
              enabled: false,
              mode: "auto",
              topN: 10,
              maxProbeCandidates: 20,
              queries: {
                federatedTopic: {
                  query: "topic:gkd-personal-feed",
                  sort: "updated",
                  quotaRatio: 0.3
                },
                subscriptionTopic: {
                  query: "topic:gkd-subscription",
                  sort: "stars",
                  quotaRatio: 0.4
                },
                keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0.3 }
              },
              excludeRepos: []
            },
            approvedDiscovered: [],
            blacklist: { repos: [], urlPrefixes: [] },
            limits: {
              maxSubscriptionBytes: 20971520,
              maxMetaBytes: 262144,
              maxDocBytes: 1048576,
              maxJsonDepth: 32,
              ttfbTimeoutMs: 5000,
              idleTimeoutMs: 5000,
              totalTimeoutMs: 15000,
              maxConcurrency: 2,
              maxRedirects: 3,
              maxEntriesPerSeed: 50,
              maxAggregatorHop: 1,
              maxConsecutiveFailures: 3
            }
          },
          null,
          2
        )
      );

      await writeFileAtomic(
        path.join(ws, "config/subscribe.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            subscription: { name: "Multi Round Feed", author: "alice-test" },
            apps: {
              mode: "allowlist",
              allowlist: ["com.example.alpha", "com.example.beta"],
              blocklist: [],
              perAppOverrides: {}
            },
            globalRules: { enabled: true, blockSources: [], maxGroups: 20 },
            filters: { includeDisabledGroups: false, categories: { include: [], exclude: [] } },
            ruleOverrides: { byFingerprint: {}, bySourceGroup: {} },
            distribution: {
              primaryChannel: "raw",
              pagesEnabled: false,
              bumpVersionOnMetadataChange: false
            },
            federation: { enabled: true, publishFeedMeta: true }
          },
          null,
          2
        )
      );

      const gkdPath = path.join(ws, "dist/gkd.json5");

      // =========================================================================
      // Round 1: Both sources alive -> v1 with 2 apps / 2 rules
      // =========================================================================
      const d1 = await runDiscover(
        createDiscoverDeps(ws, { silentLogger: true, ssrfHttp, githubApi: fakeGitHubApi })
      );
      expect(d1.output.stats.verifiedCount).toBe(2);
      const a1 = await runAudit(createAuditDeps(ws, { silentLogger: true }));
      expect(a1.pool.stats.passedRulesCount).toBe(2);
      const g1 = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
      expect(g1.changed).toBe(true);
      expect(g1.version).toBe(1);
      expect(g1.totalRules).toBe(2);

      // =========================================================================
      // Round 2: Stateless direct 200 fetch on Source A (no If-None-Match 304);
      // Source B -> transient 503 -> skipped (PROBE_ERROR, NOT DEGRADED_CACHED);
      // Corrupt Source A's blob on disk first to verify same-SHA 200 self-healing for 02_audit!
      // =========================================================================
      const blobA = d1.output.sources.find(
        (s) => s.sourceId === "gh:owner-a/repo-a"
      )?.cachedBlobPath;
      expect(blobA).toBeDefined();
      if (blobA) {
        writeFileSync(path.join(ws, blobA), "corrupted-blob-on-disk", "utf8");
      }

      const sourceACountBeforeR2 = sourceARequests.length;
      modeB = "503";
      const d2 = await runDiscover(
        createDiscoverDeps(ws, { silentLogger: true, ssrfHttp, githubApi: fakeGitHubApi })
      );
      const sourceAR2Reqs = sourceARequests.slice(sourceACountBeforeR2);
      expect(sourceAR2Reqs).toEqual([{ ifNoneMatch: undefined, status: 200 }]);
      expect(d2.output.stats.verifiedCount).toBe(1);
      expect(d2.output.stats.degradedCachedCount).toBe(0);
      expect(d2.output.sources[0]?.sourceId).toBe("gh:owner-a/repo-a");
      expect(d2.output.sources[0]?.liveness.status).toBe("ALIVE");
      expect(d2.candidates.items.find((c) => c.sourceId === "gh:owner-b/repo-b")?.disposition).toBe(
        "PROBE_ERROR"
      );
      expect(d2.state.sources["gh:owner-b/repo-b"]?.consecutiveFailures).toBe(1);
      expect(d2.state.sources["gh:owner-b/repo-b"]?.lastCachedBlobPath).toBeUndefined();

      // Self-healed blob allows 02_audit to read Source A without ERR_BLOB_INTEGRITY_MISMATCH!
      const a2 = await runAudit(createAuditDeps(ws, { silentLogger: true }));
      expect(a2.pool.partialRun).toBe(false);
      expect(a2.pool.stats.passedRulesCount).toBe(1);
      expect(a2.pool.stats.cachedReusedRulesCount).toBe(1);
      const g2 = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
      expect(g2.changed).toBe(true);
      expect(g2.version).toBe(2);
      expect(g2.totalRules).toBe(1);

      // =========================================================================
      // Round 3: Source B recovers with new rule -> ALIVE, CONTENT_CHANGED, v3 (3 rules)
      // =========================================================================
      modeB = "v2";
      const d3 = await runDiscover(
        createDiscoverDeps(ws, { silentLogger: true, ssrfHttp, githubApi: fakeGitHubApi })
      );
      const srcB3 = d3.output.sources.find((s) => s.sourceId === "gh:owner-b/repo-b");
      expect(srcB3?.liveness.status).toBe("ALIVE");
      expect(srcB3?.liveness.changeSignal).toBe("CONTENT_CHANGED");
      expect(srcB3?.liveness.consecutiveFailures).toBe(0);

      await runAudit(createAuditDeps(ws, { silentLogger: true }));
      const g3 = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
      expect(g3.changed).toBe(true);
      expect(g3.version).toBe(3);
      expect(g3.totalRules).toBe(3);

      // =========================================================================
      // Round 4: Source B archived -> immediately DEAD; Source A survives -> v4 (1 rule)
      // =========================================================================
      archivedB = true;
      const d4 = await runDiscover(
        createDiscoverDeps(ws, { silentLogger: true, ssrfHttp, githubApi: fakeGitHubApi })
      );
      expect(d4.output.stats.verifiedCount).toBe(1);
      expect(d4.output.stats.deadCount).toBe(1);
      const candB4 = d4.candidates.items.find((c) => c.sourceId === "gh:owner-b/repo-b");
      expect(candB4?.disposition).toBe("DEAD");
      expect(candB4?.reasonCode).toBe(ErrorCode.ERR_REPO_ARCHIVED);

      await runAudit(createAuditDeps(ws, { silentLogger: true }));
      const g4 = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
      expect(g4.changed).toBe(true);
      expect(g4.version).toBe(4);
      expect(g4.totalRules).toBe(1);
      const subOut4 = GkdSubscriptionOutputSchema.parse(JSON.parse(readFileSync(gkdPath, "utf8")));
      expect(subOut4.apps?.map((a) => a.id)).toEqual(["com.example.alpha"]);

      // =========================================================================
      // Round 5: Only surviving Source A exceeds whole-run runBudgetMs -> 0 alive ->
      // whole-round ERR_ZERO_ALIVE_FUSE protects previous verified-sources.json & dist/!
      // =========================================================================
      const verifiedPath = path.join(ws, ".cache/discover/verified-sources.json");
      const prevVerifiedBeforeR5 = readFileSync(verifiedPath, "utf8");
      modeA = "slow";
      await expect(
        runDiscover(
          createDiscoverDeps(ws, { silentLogger: true, ssrfHttp, githubApi: fakeGitHubApi }),
          { runBudgetMs: 40 }
        )
      ).rejects.toMatchObject({
        code: ErrorCode.ERR_ZERO_ALIVE_FUSE,
        exitCode: ExitCode.SECURITY_OR_FUSE_ABORT
      });
      expect(readFileSync(verifiedPath, "utf8")).toBe(prevVerifiedBeforeR5);

      // =========================================================================
      // Round 6: Source A exceeds perSourceTimeoutMs -> also triggers ERR_ZERO_ALIVE_FUSE
      // without overwriting previous verified-sources.json
      // =========================================================================
      await expect(
        runDiscover(
          createDiscoverDeps(ws, { silentLogger: true, ssrfHttp, githubApi: fakeGitHubApi }),
          { perSourceTimeoutMs: 40 }
        )
      ).rejects.toMatchObject({
        code: ErrorCode.ERR_ZERO_ALIVE_FUSE,
        exitCode: ExitCode.SECURITY_OR_FUSE_ABORT
      });
      expect(readFileSync(verifiedPath, "utf8")).toBe(prevVerifiedBeforeR5);
      await sleepMs(10);
    } finally {
      await ssrfHttp.close();
      await closeDispatcher();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("distinguishes whole-run runBudgetMs exhaustion from real per-source network ERR_TIMEOUT over HTTP", async () => {
    const ws = makeTempDir();

    const subA = JSON.stringify({
      id: 4201,
      name: "Fast Feed",
      version: 1,
      apps: [
        {
          id: "com.example.fast",
          name: "Fast",
          groups: [
            {
              key: 0,
              name: "Splash",
              activityIds: ".Main",
              rules: [{ key: 1, matches: '[text="跳过"]' }]
            }
          ]
        }
      ]
    });
    const subB = JSON.stringify({
      id: 4202,
      name: "Slow Feed",
      version: 1,
      apps: [
        {
          id: "com.example.slow",
          name: "Slow",
          groups: [
            {
              key: 0,
              name: "Popup",
              activityIds: ".Main",
              rules: [{ key: 1, matches: '[text="关闭广告"]' }]
            }
          ]
        }
      ]
    });

    let slowB = false;
    const server = http.createServer((req, res) => {
      if (req.url === "/fast.json5") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(subA);
        return;
      }
      if (req.url === "/slow.json5") {
        if (slowB) {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(subB);
            }
          }, 400);
          req.on("close", () => clearTimeout(timer));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(subB);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const { dispatcher, close: closeDispatcher } = createLoopbackDispatcher(addr.port);
    const ssrfHttp = new UndiciSsrfHttpAdapter({ dispatcher });

    const fakeGitHubApi: GitHubApiPort = {
      hasToken: () => true,
      getRateLimit: () => ({
        remaining: 4000,
        resetAtEpochSec: Math.floor(Date.now() / 1000) + 3600
      }),
      searchRepositories: async () => [],
      getRepoMeta: async () => {
        throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, "HTTP 404");
      },
      listContents: async () => [],
      getLatestReleaseAssets: async () => []
    };

    try {
      const writeSourcesCfg = async (ttfbTimeoutMs: number, totalTimeoutMs: number) => {
        await writeFileAtomic(
          path.join(ws, "config/sources.json"),
          JSON.stringify(
            {
              schemaVersion: 1,
              self: { repo: "alice-test/timeout-contract-feed" },
              pinned: [
                { type: "url", id: "fast", url: "https://feed.example.test/fast.json5" },
                { type: "url", id: "slow", url: "https://feed.example.test/slow.json5" }
              ],
              seeds: [],
              discover: {
                enabled: false,
                mode: "auto",
                topN: 10,
                maxProbeCandidates: 10,
                queries: {
                  federatedTopic: {
                    query: "topic:gkd-personal-feed",
                    sort: "updated",
                    quotaRatio: 0.3
                  },
                  subscriptionTopic: {
                    query: "topic:gkd-subscription",
                    sort: "stars",
                    quotaRatio: 0.4
                  },
                  keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0.3 }
                },
                excludeRepos: []
              },
              approvedDiscovered: [],
              blacklist: { repos: [], urlPrefixes: [] },
              limits: {
                maxSubscriptionBytes: 20971520,
                maxMetaBytes: 262144,
                maxDocBytes: 1048576,
                maxJsonDepth: 32,
                ttfbTimeoutMs,
                idleTimeoutMs: 5000,
                totalTimeoutMs,
                maxConcurrency: 2,
                maxRedirects: 3,
                maxEntriesPerSeed: 50,
                maxAggregatorHop: 1,
                maxConsecutiveFailures: 2
              }
            },
            null,
            2
          )
        );
      };

      const makeDeps = () => ({
        ...createDiscoverDeps(ws, { silentLogger: true, ssrfHttp, githubApi: fakeGitHubApi }),
        gitIdentity: {
          getOriginRemoteUrl: async () => null,
          getCurrentBranch: async () => "main"
        }
      });

      // Round 1: Populate both sources
      await writeSourcesCfg(5000, 15000);
      const r1 = await runDiscover(makeDeps());
      expect(r1.output.stats.verifiedCount).toBe(2);
      const slowId = r1.output.sources.find(
        (s) => s.resolvedUrl === "https://feed.example.test/slow.json5"
      )?.sourceId;
      expect(slowId).toBeDefined();

      // Round 2: Whole-run runBudgetMs=120ms completes fast source and aborts slow source ->
      // slow is skipped (PROBE_ERROR, BUDGET_EXHAUSTED), partialRun=true, consecutiveFailures MUST remain 0!
      slowB = true;
      const r2 = await runDiscover(makeDeps(), { runBudgetMs: 120 });
      expect(r2.output.partialRun).toBe(true);
      expect(r2.output.warnings).toContain("DISCOVER_BUDGET_EXHAUSTED");
      expect(r2.output.stats.verifiedCount).toBe(1);
      expect(r2.output.stats.degradedCachedCount).toBe(0);
      const slowCand2 = r2.candidates.items.find(
        (c) => c.primaryUrl === "https://feed.example.test/slow.json5"
      );
      expect(slowCand2?.disposition).toBe("PROBE_ERROR");
      expect(slowCand2?.reasonCode).toBe(ErrorCode.BUDGET_EXHAUSTED);
      if (slowId) {
        expect(r2.state.sources[slowId]?.consecutiveFailures).toBe(0);
      }

      // Round 3 & 4: perSourceTimeoutMs=40ms over real HTTP (NO runBudgetMs) ->
      // counts as ERR_TIMEOUT and increments consecutiveFailures: 1 (PROBE_ERROR), then 2 (DEAD)!
      const r3 = await runDiscover(makeDeps(), { perSourceTimeoutMs: 40 });
      expect(r3.output.partialRun).toBe(false);
      expect(r3.output.warnings).not.toContain("DISCOVER_BUDGET_EXHAUSTED");
      expect(r3.output.stats.verifiedCount).toBe(1);
      expect(r3.output.stats.degradedCachedCount).toBe(0);
      expect(
        r3.candidates.items.find((c) => c.primaryUrl === "https://feed.example.test/slow.json5")
          ?.disposition
      ).toBe("PROBE_ERROR");
      if (slowId) {
        expect(r3.state.sources[slowId]?.consecutiveFailures).toBe(1);
      }

      const r4 = await runDiscover(makeDeps(), { perSourceTimeoutMs: 40 });
      expect(r4.output.partialRun).toBe(false);
      expect(r4.output.stats.verifiedCount).toBe(1);
      expect(r4.output.stats.deadCount).toBe(1);
      const slowCand4 = r4.candidates.items.find(
        (c) => c.primaryUrl === "https://feed.example.test/slow.json5"
      );
      expect(slowCand4?.disposition).toBe("DEAD");
      expect(slowCand4?.reasonCode).toBe(ErrorCode.ERR_TIMEOUT);

      // Round 5 & 6: Recover slow source, then verify real network ttfbTimeoutMs=100ms also reaches DEAD
      slowB = false;
      const r5Recover = await runDiscover(makeDeps());
      expect(r5Recover.output.stats.verifiedCount).toBe(2);

      slowB = true;
      await writeSourcesCfg(100, 500);
      const r6Net1 = await runDiscover(makeDeps());
      expect(r6Net1.output.partialRun).toBe(false);
      expect(r6Net1.output.stats.verifiedCount).toBe(1);
      if (slowId) {
        expect(r6Net1.state.sources[slowId]?.consecutiveFailures).toBe(1);
      }

      const r7Net2 = await runDiscover(makeDeps());
      expect(r7Net2.output.stats.verifiedCount).toBe(1);
      expect(r7Net2.output.stats.deadCount).toBe(1);
      const slowCandNet2 = r7Net2.candidates.items.find(
        (c) => c.primaryUrl === "https://feed.example.test/slow.json5"
      );
      expect(slowCandNet2?.disposition).toBe("DEAD");
      expect(slowCandNet2?.reasonCode).toBe(ErrorCode.ERR_TIMEOUT);
    } finally {
      expect(FatalError).toBeDefined();
      await ssrfHttp.close();
      await closeDispatcher();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
