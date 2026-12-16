import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import { buildCli } from "../../src/composition/cli/index.js";
import { createAuditDeps } from "../../src/composition/container.js";
import {
  AuditDecisionsConfigSchema,
  ErrorCode,
  type InteractivePromptPort,
  type VerifiedSourcesOutput
} from "../../src/contracts/index.js";
import { sha256Hex } from "../../src/domain/index.js";
import {
  filterPendingReviewItems,
  reviewInteractive,
  runAudit,
  summarizePendingReviewItems
} from "../../src/stages/audit/index.js";
import { makeDefaultSubscribeConfig } from "../aggregate/helpers.js";
import { InMemoryAuditHarness } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-review-by-app-"));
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
  name: "Multi App Review Fixture",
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

async function setupWorkspaceWithPending(ws: string): Promise<void> {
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
          name: "Multi App Review Fixture",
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
}

describe("Audit pending review filtering and per-app interactive review", () => {
  it("filters and summarizes pending review items by scope, appId, and MR code", async () => {
    const h = new InMemoryAuditHarness();
    h.addSource({ sourceId: "gh:example-owner/multi-sub", rawJson5: MULTI_APP_SUB });
    const res = await runAudit(h.createDeps());

    expect(res.pending.pendingCount).toBe(3);

    const summary = summarizePendingReviewItems(res.pending.items, new Set(["com.example.alpha"]));
    expect(summary.totalCount).toBe(3);
    expect(summary.globalCount).toBe(1);
    expect(summary.appItemCount).toBe(2);
    expect(summary.distinctAppsCount).toBe(2);
    expect(summary.subscribedAppItemCount).toBe(1);

    const globalOnly = filterPendingReviewItems(res.pending.items, { scope: "global" });
    expect(globalOnly).toHaveLength(1);
    expect(globalOnly[0]?.scope).toBe("global");

    const alphaOnly = filterPendingReviewItems(res.pending.items, {
      appIds: ["com.example.alpha"]
    });
    expect(alphaOnly).toHaveLength(1);
    expect(alphaOnly[0]?.occurrences[0]?.appId).toBe("com.example.alpha");

    const mr03Only = filterPendingReviewItems(res.pending.items, { mrCodes: ["mr-03"] });
    expect(mr03Only).toHaveLength(1);
    expect(mr03Only[0]?.occurrences[0]?.appId).toBe("com.example.beta");
  });

  it("never auto-approves on SKIP or QUIT and saves progress when user selects QUIT", async () => {
    const h = new InMemoryAuditHarness();
    h.addSource({ sourceId: "gh:example-owner/multi-sub", rawJson5: MULTI_APP_SUB });
    await runAudit(h.createDeps());

    // 1) SKIP leaves zero decisions saved
    const skipPrompt: InteractivePromptPort = {
      isInteractive: () => true,
      confirm: async () => true,
      select: async () => "SKIP" as never,
      checkbox: async () => [],
      input: async () => ""
    };
    const skipRes = await reviewInteractive({
      ledgerStore: h.ledgerStore,
      prompt: skipPrompt,
      clock: h.clock,
      filter: { scope: "app" }
    });
    expect(skipRes.matchedCount).toBe(2);
    expect(skipRes.reviewedCount).toBe(0);
    expect(skipRes.approvedCount).toBe(0);
    expect(skipRes.skippedCount).toBe(2);
    expect(skipRes.stoppedEarly).toBe(false);
    expect(Object.keys(h.decisions.decisions)).toHaveLength(0);

    // 2) APPROVE then QUIT saves only the approved item and stops early
    const choices: Array<"APPROVE" | "QUIT"> = ["APPROVE", "QUIT"];
    let callIdx = 0;
    const quitPrompt: InteractivePromptPort = {
      isInteractive: () => true,
      confirm: async () => true,
      select: async () => {
        const next = choices[callIdx] ?? "QUIT";
        callIdx += 1;
        return next as never;
      },
      checkbox: async () => [],
      input: async () => "verified ok"
    };

    const quitRes = await reviewInteractive({
      ledgerStore: h.ledgerStore,
      prompt: quitPrompt,
      clock: h.clock,
      filter: { scope: "app" }
    });

    expect(quitRes.matchedCount).toBe(2);
    expect(quitRes.reviewedCount).toBe(1);
    expect(quitRes.approvedCount).toBe(1);
    expect(quitRes.stoppedEarly).toBe(true);
    expect(Object.keys(h.decisions.decisions)).toHaveLength(1);
  });

  it("supports CLI audit list-pending, filtered audit review, and rejects empty filter arguments", async () => {
    const ws = makeTempDir();
    await setupWorkspaceWithPending(ws);
    const cli = buildCli(ws);

    // 1) audit list-pending --subscribed --json
    const pendingSubOut = await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "audit", "list-pending", "--subscribed", "--json"]);
    });
    const pendingSub = JSON.parse(pendingSubOut) as {
      totalPendingCount: number;
      matchedCount: number;
      overall: { globalCount: number; subscribedAppItemCount: number };
      items: Array<{ appIds: string[] }>;
    };
    expect(pendingSub.totalPendingCount).toBe(3);
    expect(pendingSub.matchedCount).toBe(1);
    expect(pendingSub.overall.globalCount).toBe(1);
    expect(pendingSub.overall.subscribedAppItemCount).toBe(1);
    expect(pendingSub.items[0]?.appIds).toEqual(["com.example.alpha"]);

    // 2) audit list-pending --scope global --json
    const pendingGlobalOut = await captureStdout(async () => {
      await cli.parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "list-pending",
        "--scope",
        "global",
        "--json"
      ]);
    });
    const pendingGlobal = JSON.parse(pendingGlobalOut) as {
      matchedCount: number;
      items: Array<{ scope: string }>;
    };
    expect(pendingGlobal.matchedCount).toBe(1);
    expect(pendingGlobal.items[0]?.scope).toBe("global");

    // 3) Reject empty or invalid filter arguments
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "list-pending", "--app", ""])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "list-pending",
        "--app",
        "com.example.alpha,"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "list-pending", "--mr", "   "])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "list-pending", "--query", "   "])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "list-pending", "--scope", "invalid"])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });

    // 4) CLI audit review --app com.example.alpha with mock interactive prompt
    const interactivePrompt: InteractivePromptPort = {
      isInteractive: () => true,
      confirm: async () => true,
      select: async () => "APPROVE" as never,
      checkbox: async () => [],
      input: async () => "checked alpha"
    };
    const interactiveCli = buildCli(ws, { prompt: interactivePrompt });
    const reviewOut = await captureStdout(async () => {
      await interactiveCli.parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "review",
        "--app",
        "com.example.alpha",
        "--json"
      ]);
    });
    const reviewJson = JSON.parse(reviewOut) as { matchedCount: number; approvedCount: number };
    expect(reviewJson.matchedCount).toBe(1);
    expect(reviewJson.approvedCount).toBe(1);

    const savedDecisions = AuditDecisionsConfigSchema.parse(
      JSON.parse(readFileSync(path.join(ws, "config/audit-decisions.json"), "utf8"))
    );
    expect(Object.keys(savedDecisions.decisions)).toHaveLength(1);
  });
});
