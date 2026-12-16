import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import { buildCli } from "../../src/composition/cli/index.js";
import { createAggregateDeps, createAuditDeps } from "../../src/composition/container.js";
import type { VerifiedSourcesOutput } from "../../src/contracts/index.js";
import {
  createSubscriptionMatcher,
  resolveSubscribedAppIds,
  sha256Hex
} from "../../src/domain/index.js";
import { runAggregate } from "../../src/stages/aggregate/index.js";
import { runAudit } from "../../src/stages/audit/index.js";
import { makeDefaultSubscribeConfig } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-sub-select-"));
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
  name: "Multi App Selection Fixture",
  version: 1,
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

async function setupWorkspace(ws: string): Promise<void> {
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
          name: "Multi App Selection Fixture",
          version: 1,
          appCount: 2,
          globalGroupCount: 0,
          validRuleCount: 4
        },
        fingerprints: {
          contentHash: rawSha,
          metadataHash: rawSha,
          totalRuleCount: 4,
          novelRuleCount: 4,
          novelAppCount: 2,
          novelGlobalRuleCount: 0,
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
    path.join(ws, "config/subscribe.json"),
    JSON.stringify(
      makeDefaultSubscribeConfig({
        apps: {
          mode: "allowlist",
          allowlist: ["com.example.alpha"]
        }
      }),
      null,
      2
    )
  );

  await runAudit(createAuditDeps(ws, { silentLogger: true }));
  await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
}

describe("Live subscription matcher and subscribe list-apps selection", () => {
  it("matches allowlist, blocklist, and custom app rules accurately", () => {
    const allowCfg = makeDefaultSubscribeConfig({
      apps: { mode: "allowlist", allowlist: ["com.example.alpha"], blocklist: [] }
    });
    const allowMatcher = createSubscriptionMatcher(allowCfg, ["com.example.custom"]);
    expect(allowMatcher.isAppSubscribed("com.example.alpha")).toBe(true);
    expect(allowMatcher.isAppSubscribed("com.example.custom")).toBe(true);
    expect(allowMatcher.isAppSubscribed("com.example.beta")).toBe(false);

    const allowResolved = resolveSubscribedAppIds(
      allowCfg,
      ["com.example.custom"],
      ["com.example.alpha", "com.example.beta"]
    );
    expect([...allowResolved].sort()).toEqual(["com.example.alpha", "com.example.custom"]);

    const blockCfg = makeDefaultSubscribeConfig({
      apps: { mode: "all_except", allowlist: [], blocklist: ["com.example.beta"] }
    });
    const blockMatcher = createSubscriptionMatcher(blockCfg, ["com.example.custom"]);
    expect(blockMatcher.isAppSubscribed("com.example.alpha")).toBe(true);
    expect(blockMatcher.isAppSubscribed("com.example.beta")).toBe(false);
    expect(blockMatcher.isAppSubscribed("com.example.custom")).toBe(true);

    const blockResolved = resolveSubscribedAppIds(
      blockCfg,
      ["com.example.custom"],
      ["com.example.alpha", "com.example.beta"]
    );
    expect([...blockResolved].sort()).toEqual(["com.example.alpha", "com.example.custom"]);
  });

  it("reflects live subscription config immediately after subscribe add in list-apps and reports pendingReviewCount", async () => {
    const ws = makeTempDir();
    await setupWorkspace(ws);
    const cli = buildCli(ws);

    // Before subscribe add: only alpha is subscribed, beta is unsubscribed; both have 1 pending item
    const initialSubOut = await captureStdout(async () => {
      await cli.parseAsync([
        "node",
        "gkd-feed",
        "subscribe",
        "list-apps",
        "--subscribed",
        "--json"
      ]);
    });
    const initialSub = JSON.parse(initialSubOut) as {
      totalAppsCount: number;
      subscribedAppsCount: number;
      catalogSnapshotSubscribedAppsCount: number;
      matchedCount: number;
      apps: Array<{ appId: string; pendingReviewCount: number }>;
    };
    expect(initialSub.totalAppsCount).toBe(2);
    expect(initialSub.subscribedAppsCount).toBe(1);
    expect(initialSub.catalogSnapshotSubscribedAppsCount).toBe(1);
    expect(initialSub.matchedCount).toBe(1);
    expect(initialSub.apps[0]?.appId).toBe("com.example.alpha");
    expect(initialSub.apps[0]?.pendingReviewCount).toBe(1);

    const initialUnsubOut = await captureStdout(async () => {
      await cli.parseAsync([
        "node",
        "gkd-feed",
        "subscribe",
        "list-apps",
        "--unsubscribed",
        "--json"
      ]);
    });
    const initialUnsub = JSON.parse(initialUnsubOut) as {
      matchedCount: number;
      apps: Array<{ appId: string; pendingReviewCount: number }>;
    };
    expect(initialUnsub.matchedCount).toBe(1);
    expect(initialUnsub.apps[0]?.appId).toBe("com.example.beta");
    expect(initialUnsub.apps[0]?.pendingReviewCount).toBe(1);

    // Add com.example.beta without re-running aggregate or refresh-catalog
    await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "subscribe", "add", "com.example.beta", "--json"]);
    });

    // Immediately reflect live subscription config while distinguishing catalog snapshot count
    const afterAddOut = await captureStdout(async () => {
      await cli.parseAsync([
        "node",
        "gkd-feed",
        "subscribe",
        "list-apps",
        "--subscribed",
        "--json"
      ]);
    });
    const afterAdd = JSON.parse(afterAddOut) as {
      subscribedAppsCount: number;
      catalogSnapshotSubscribedAppsCount: number;
      matchedCount: number;
      apps: Array<{ appId: string; isSubscribed: boolean }>;
    };
    expect(afterAdd.subscribedAppsCount).toBe(2);
    expect(afterAdd.catalogSnapshotSubscribedAppsCount).toBe(1);
    expect(afterAdd.matchedCount).toBe(2);
    expect(afterAdd.apps.map((a) => a.appId)).toEqual(["com.example.alpha", "com.example.beta"]);
    expect(afterAdd.apps.every((a) => a.isSubscribed)).toBe(true);
  });
});
