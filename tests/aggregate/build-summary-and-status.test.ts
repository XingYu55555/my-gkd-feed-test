import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_AUDIT_POLICY, writeFileAtomic } from "../../src/adapters/storage/index.js";
import { buildCli } from "../../src/composition/cli/index.js";
import { createAggregateDeps, createAuditDeps } from "../../src/composition/container.js";
import type { VerifiedSourcesOutput } from "../../src/contracts/index.js";
import { sha256Hex } from "../../src/domain/index.js";
import { runAggregate } from "../../src/stages/aggregate/index.js";
import { runAudit } from "../../src/stages/audit/index.js";
import { makeDefaultSubscribeConfig } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-status-summary-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let buf = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
  }
  return buf;
}

const MULTI_APP_SUB = `{
  id: 901,
  name: "Multi App Status Fixture",
  version: 1,
  globalGroups: [
    {
      key: 0,
      name: "Global Skip",
      matchTime: 5000,
      rules: [{ key: 1, matches: '[text="跳过"]' }]
    }
  ],
  apps: [
    {
      id: "com.example.alpha",
      name: "Alpha App",
      groups: [
        {
          key: 0,
          name: "Splash",
          activityIds: ".Main",
          rules: [
            { key: 1, matches: '[text="跳过"]' },
            { key: 2, position: { left: 10, top: 20 }, matches: '[id="com.example.alpha:id/skip_box"]' }
          ]
        }
      ]
    },
    {
      id: "com.example.beta",
      name: "Beta App",
      groups: [
        {
          key: 0,
          name: "Popup",
          activityIds: ".Home",
          rules: [
            { key: 1, matches: '[text="关闭"]' },
            { key: 2, matches: '[text~="^广告[0-9]+秒$"]' }
          ]
        }
      ]
    }
  ]
}`;

async function setupWorkspace(ws: string, allowlist: string[]): Promise<void> {
  const rawBytes = new TextEncoder().encode(MULTI_APP_SUB);
  const rawSha = sha256Hex(rawBytes);
  const blobRel = `.cache/discover/blobs/${rawSha}.blob`;
  await writeFileAtomic(path.join(ws, blobRel), rawBytes);

  const verified: VerifiedSourcesOutput = {
    schemaVersion: 1,
    generatedAt: "2026-12-16T00:00:00.000Z",
    discoverMode: "auto",
    partialRun: false,
    warnings: [],
    stats: {
      totalProbed: 1,
      verifiedCount: 1,
      changedSinceLastDiscoverCount: 1,
      degradedCachedCount: 0,
      redundantSkippedCount: 0,
      deadCount: 0,
      pendingApprovalCount: 0
    },
    sources: [
      {
        sourceId: "gh:example-owner/multi-sub",
        tier: "pinned",
        kind: "original",
        repo: "example-owner/multi-sub",
        defaultBranch: "main",
        resolvedUrl:
          "https://raw.githubusercontent.com/example-owner/multi-sub/main/dist/gkd.json5",
        mirrorUrls: [],
        locateLevel: 1,
        cachedBlobPath: blobRel,
        rawFileSha256: rawSha,
        byteSize: rawBytes.byteLength,
        subscriptionMeta: {
          id: 901,
          name: "Multi App Status Fixture",
          version: 1,
          appCount: 2,
          globalGroupCount: 1,
          validRuleCount: 5
        },
        fingerprints: {
          contentHash: rawSha,
          metadataHash: rawSha,
          totalRuleCount: 5,
          novelRuleCount: 5,
          novelAppCount: 2,
          novelGlobalRuleCount: 1,
          overlapRatio: 0,
          fingerprintIndexPath: `.cache/discover/fingerprints/${rawSha}.json`
        },
        liveness: {
          status: "ALIVE",
          changeSignal: "FIRST_SEEN",
          changedSinceLastDiscover: true,
          lastSubstantiveChangeAt: "2026-12-16T00:00:00.000Z",
          emptyBumpStreak: 0,
          consecutiveFailures: 0,
          lastVerifiedAt: "2026-12-16T00:00:00.000Z"
        },
        federation: {
          hasFeedMeta: false,
          hop: 0,
          upstreams: [],
          cycleWarning: false
        }
      }
    ]
  };

  await writeFileAtomic(
    path.join(ws, ".cache/discover/verified-sources.json"),
    JSON.stringify(verified, null, 2)
  );
  await writeFileAtomic(
    path.join(ws, "config/audit-policy.json"),
    JSON.stringify({ ...DEFAULT_AUDIT_POLICY, mode: "strict" }, null, 2)
  );
  await writeFileAtomic(
    path.join(ws, "config/subscribe.json"),
    JSON.stringify(
      makeDefaultSubscribeConfig({
        apps: {
          mode: "allowlist",
          allowlist
        }
      }),
      null,
      2
    )
  );

  await runAudit(createAuditDeps(ws, { silentLogger: true }));
  await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
}

describe("CLI status funnel summary and aggregate build report summary", () => {
  it("reports empty status gracefully before first run and full funnel plus build report after aggregate", async () => {
    const ws = makeTempDir();
    const cli = buildCli(ws);

    // 1) Before any run: status --json returns nulls
    const emptyOut = await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "status", "--json"]);
    });
    const emptyStatus = JSON.parse(emptyOut) as {
      discover: unknown;
      audit: unknown;
      dist: { published: boolean };
    };
    expect(emptyStatus.discover).toBeNull();
    expect(emptyStatus.audit).toBeNull();
    expect(emptyStatus.dist.published).toBe(false);

    // 2) Populate via real audit + aggregate
    await setupWorkspace(ws, ["com.example.alpha"]);

    const statusOut = await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "status", "--json"]);
    });
    const status = JSON.parse(statusOut) as {
      discover: { verifiedCount: number };
      audit: {
        passedRulesCount: number;
        reviewRulesCount: number;
        pending: { totalCount: number; globalCount: number; subscribedAppItemCount: number };
      };
      subscription: { poolAppsCount: number; subscribedPoolAppsCount: number };
      dist: { published: boolean; version: number; ruleCount: number };
    };
    expect(status.discover.verifiedCount).toBe(1);
    expect(status.audit.passedRulesCount).toBe(2);
    expect(status.audit.reviewRulesCount).toBe(3);
    expect(status.audit.pending.totalCount).toBe(3);
    expect(status.audit.pending.globalCount).toBe(1);
    expect(status.audit.pending.subscribedAppItemCount).toBe(1);
    expect(status.subscription.poolAppsCount).toBe(2);
    expect(status.subscription.subscribedPoolAppsCount).toBe(1);
    expect(status.dist.published).toBe(true);
    expect(status.dist.version).toBe(1);
    expect(status.dist.ruleCount).toBe(1);

    // Human-readable funnel output
    const textOut = await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "status"]);
    });
    expect(textOut).toContain("GKD Personal Feed Status:");
    expect(textOut).toContain("Pool & Subscription");
    expect(textOut).toContain("Published Dist");

    // dist/audit-report.md includes upstream pool & subscribed app summary lines
    const reportMd = readFileSync(path.join(ws, "dist/audit-report.md"), "utf8");
    expect(reportMd).toContain("上游审核池: 1 个已验活源 / 可用池 2 个应用");
    expect(reportMd).toContain("实际订阅应用: 1 个");
  });

  it("distinguishes live subscription counts from catalog snapshot and published dist after subscribe add", async () => {
    const ws = makeTempDir();
    await setupWorkspace(ws, ["com.example.alpha"]);
    const cli = buildCli(ws);

    await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "subscribe", "add", "com.example.beta", "--json"]);
    });

    const statusOut = await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "status", "--json"]);
    });
    const status = JSON.parse(statusOut) as {
      audit: { pending: { subscribedAppItemCount: number } };
      subscription: {
        allowlistCount: number;
        subscribedPoolAppsCount: number;
        catalogSnapshotSubscribedAppsCount: number;
      };
      dist: { published: boolean; ruleCount: number };
    };
    expect(status.subscription.allowlistCount).toBe(2);
    expect(status.subscription.subscribedPoolAppsCount).toBe(2);
    expect(status.subscription.catalogSnapshotSubscribedAppsCount).toBe(1);
    expect(status.audit.pending.subscribedAppItemCount).toBe(2);
    expect(status.dist.published).toBe(true);
    expect(status.dist.ruleCount).toBe(1);
  });

  it("includes poolStats in cold-start audit report when zero rules are subscribed", async () => {
    const ws = makeTempDir();
    await setupWorkspace(ws, []);

    const coldReport = readFileSync(path.join(ws, "dist/audit-report.md"), "utf8");
    expect(coldReport).toContain("状态: 冷启动");
    expect(coldReport).toContain("审核池概况: 1 个已验活源");
  });
});
