import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_AUDIT_POLICY,
  DiskAuditLedgerStoreAdapter,
  DiskReadonlyAuditPoolAdapter,
  writeFileAtomic
} from "../../src/adapters/storage/index.js";
import { createAggregateDeps, createAuditDeps } from "../../src/composition/container.js";
import {
  type AiSuggestPluginPort,
  AuditDecisionSourceSchema,
  AuditPolicyConfigSchema,
  AuditPolicyModeSchema,
  type AuditPoolOutput,
  ErrorCode,
  ExitCode,
  LegacyAuditPoolV1Schema,
  type RuleFingerprint,
  type SnapshotVerifierPort
} from "../../src/contracts/index.js";
import { extractNormalizedSubscription, sha256Hex } from "../../src/domain/index.js";
import { refreshPoolCatalog, runAggregate } from "../../src/stages/aggregate/index.js";
import { computeAuditPolicyVersion, runAudit } from "../../src/stages/audit/index.js";
import {
  MemoryDistPublishStore,
  makeDefaultSubscribeConfig,
  makeFakeAggregateDeps,
  makePoolFromRawSubscriptions
} from "../aggregate/helpers.js";
import { assertFatalError, InMemoryAuditHarness, makeDefaultTestPolicy } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-audit-mode-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function mustGetFp(
  map: ReadonlyMap<number | undefined, RuleFingerprint>,
  key: number
): RuleFingerprint {
  const fp = map.get(key);
  if (!fp) throw new Error(`Missing ruleFingerprint for key ${key}`);
  return fp;
}

describe("Audit Policy Modes (hard_only / off / strict), ADR-05 Isolation & Aggregate Pool Guard", () => {
  it("defaults omitted mode to hard_only with identical auditPolicyVersion hash and distinct hashes across all 3 modes", () => {
    const rawPolicy = JSON.parse(
      readFileSync(path.resolve(process.cwd(), "config/audit-policy.example.json"), "utf8")
    ) as Record<string, unknown>;
    expect(rawPolicy.mode).toBeUndefined();

    const parsedDefault = AuditPolicyConfigSchema.parse(rawPolicy);
    expect(parsedDefault.mode).toBe("hard_only");

    const parsedExplicitHardOnly = AuditPolicyConfigSchema.parse({
      ...rawPolicy,
      mode: "hard_only"
    });
    const parsedOff = AuditPolicyConfigSchema.parse({ ...rawPolicy, mode: "off" });
    const parsedStrict = AuditPolicyConfigSchema.parse({ ...rawPolicy, mode: "strict" });

    const vDefault = computeAuditPolicyVersion(parsedDefault);
    const vHardOnly = computeAuditPolicyVersion(parsedExplicitHardOnly);
    const vOff = computeAuditPolicyVersion(parsedOff);
    const vStrict = computeAuditPolicyVersion(parsedStrict);

    expect(vDefault).toBe(vHardOnly);
    expect(new Set([vHardOnly, vOff, vStrict]).size).toBe(3);
    expect(AuditPolicyModeSchema.options).toEqual(["hard_only", "off", "strict"]);
    expect(AuditDecisionSourceSchema.options).toEqual([
      "STATIC_AUTO",
      "POLICY_ADVISORY_PASS",
      "HUMAN_APPROVED",
      "HUMAN_OVERRIDDEN_HARD_REJECT"
    ]);
  });

  it("hard_only: blocks HR, admits MR as POLICY_ADVISORY_PASS with ADVISORY reminders, honors APPROVE/REJECT & Rule A", async () => {
    const h = new InMemoryAuditHarness();
    h.policy = makeDefaultTestPolicy({ mode: "hard_only" });

    const raw = `{
      id: 101,
      name: "HardOnlySub",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "MixedGroup",
              activityIds: ".MainActivity",
              rules: [
                { key: 1, matches: '[text="跳过"]' },
                { key: 2, position: { left: 10, top: 20 }, matches: '[text="跳过"]' },
                { key: 3, matches: '[text="确认支付"]' },
                { key: 4, preKeys: [3], position: { left: 5, top: 5 }, matches: '[text="关闭"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const norm = extractNormalizedSubscription(raw);
    const byKey = new Map(norm.rules.map((r) => [r.ruleKey, r.ruleFingerprint as RuleFingerprint]));
    const fpClean = mustGetFp(byKey, 1);
    const fpMr = mustGetFp(byKey, 2);
    const fpHr = mustGetFp(byKey, 3);
    const fpDepOnHr = mustGetFp(byKey, 4);

    h.addSource({ sourceId: "gh:example-owner/hard-only-sub", rawJson5: raw });

    const seenByAi: string[] = [];
    const mockAi: AiSuggestPluginPort = {
      id: "mock-ai",
      async reviewBatch(items) {
        for (const it of items) seenByAi.push(it.ruleFingerprint);
        return items.map((it) => ({
          providerId: "mock-ai",
          ruleFingerprint: it.ruleFingerprint,
          suggestion: "SUGGEST_APPROVE",
          confidence: "MEDIUM",
          riskAnalysis: "Explained MR-04 position rule.",
          humanChecklist: ["Verify coordinates"]
        }));
      }
    };
    h.policy = makeDefaultTestPolicy({
      mode: "hard_only",
      aiSuggest: {
        enabled: true,
        maxBatchSize: 10,
        maxCallsPerRun: 10,
        timeoutMs: 5000,
        providers: [
          {
            id: "mock-ai",
            type: "openai_compatible",
            baseUrl: "https://api.example.com/v1",
            model: "mock-1",
            apiKeyEnv: "MOCK_AI_KEY"
          }
        ]
      }
    });

    const r1 = await runAudit(h.createDeps({ aiSuggestPlugins: [mockAi] }));

    // Partition invariant: passed + review + rejected === total
    expect(r1.pool.policyMode).toBe("hard_only");
    expect(r1.report.policyMode).toBe("hard_only");
    expect(r1.pending.policyMode).toBe("hard_only");
    expect(r1.pending.pendingDisposition).toBe("ADVISORY");
    expect(r1.pool.stats.totalRulesEvaluated).toBe(4);
    expect(r1.pool.stats.passedRulesCount).toBe(2);
    expect(r1.pool.stats.reviewRulesCount).toBe(0);
    expect(r1.pool.stats.advisoryReviewRulesCount).toBe(1);
    expect(r1.pool.stats.rejectedRulesCount).toBe(2);
    expect(
      r1.pool.stats.passedRulesCount +
        r1.pool.stats.reviewRulesCount +
        r1.pool.stats.rejectedRulesCount
    ).toBe(r1.pool.stats.totalRulesEvaluated);

    const poolRules = r1.pool.sources[0]?.rules ?? [];
    expect(poolRules.find((r) => r.ruleFingerprint === fpClean)?.auditProof.decisionSource).toBe(
      "STATIC_AUTO"
    );
    expect(poolRules.find((r) => r.ruleFingerprint === fpMr)?.auditProof.decisionSource).toBe(
      "POLICY_ADVISORY_PASS"
    );
    // HR-07 and Rule A dependent fpDepOnHr are both rejected and NEVER enter pending-review or AI!
    expect(poolRules.some((r) => r.ruleFingerprint === fpHr)).toBe(false);
    expect(poolRules.some((r) => r.ruleFingerprint === fpDepOnHr)).toBe(false);
    expect(r1.pending.items.map((i) => i.ruleFingerprint)).toEqual([fpMr]);
    expect(seenByAi).toEqual([fpMr]);
    const pack1 = h.reviewPacks.get(".audit/review-pack-01.md") ?? "";
    expect(pack1).toContain("Disposition: `ADVISORY`");
    expect(pack1).toContain(fpMr);
    expect(pack1).not.toContain(fpDepOnHr);

    // Human APPROVE on fpMr switches decisionSource to HUMAN_APPROVED and dismisses advisory reminder
    h.decisions = {
      schemaVersion: 1,
      decisions: {
        [fpMr]: { decision: "APPROVE", decidedAt: "2026-12-12T12:00:00.000Z" }
      }
    };
    const r2 = await runAudit(h.createDeps({ aiSuggestPlugins: [mockAi] }));
    expect(
      r2.pool.sources[0]?.rules.find((r) => r.ruleFingerprint === fpMr)?.auditProof.decisionSource
    ).toBe("HUMAN_APPROVED");
    expect(r2.pool.stats.advisoryReviewRulesCount).toBe(0);
    expect(r2.pending.pendingCount).toBe(0);

    // Human REJECT on fpMr blocks it completely out of pool and advisory list
    h.decisions = {
      schemaVersion: 1,
      decisions: {
        [fpMr]: { decision: "REJECT", decidedAt: "2026-12-12T12:05:00.000Z" }
      }
    };
    const r3 = await runAudit(h.createDeps({ aiSuggestPlugins: [mockAi] }));
    expect(r3.pool.sources[0]?.rules.some((r) => r.ruleFingerprint === fpMr)).toBe(false);
    expect(r3.report.rejectedRules.some((r) => r.ruleFingerprint === fpMr)).toBe(true);
    expect(r3.pending.pendingCount).toBe(0);
  });

  it("ADR-05 strict AI zero-visibility: Rule B orphan PASS & human-overridden REJECT never reach AI, advisoryCache, or review-pack", async () => {
    const h = new InMemoryAuditHarness();
    h.policy = makeDefaultTestPolicy({
      mode: "hard_only",
      sensitivePackages: ["com.example.wallet"],
      aiSuggest: {
        enabled: true,
        maxBatchSize: 10,
        maxCallsPerRun: 10,
        timeoutMs: 5000,
        providers: [
          {
            id: "mock-ai",
            type: "openai_compatible",
            baseUrl: "https://api.example.com/v1",
            model: "mock-1",
            apiKeyEnv: "MOCK_AI_KEY"
          }
        ]
      }
    });

    const raw = `{
      id: 102,
      name: "Adr05OrphanSub",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "PassOrphanGroup",
              activityIds: ".Main",
              rules: [
                { key: 1, matches: '[text="跳过"]' },
                { key: 2, preKeys: [1], matches: '[text="确认支付"]' }
              ]
            }
          ]
        },
        {
          id: "com.example.wallet",
          groups: [
            {
              key: 1,
              name: "OverriddenRejectOrphanGroup",
              activityIds: ".Main",
              rules: [
                { key: 10, matches: '[text="跳过"]' },
                { key: 11, preKeys: [10], matches: '[text="确认支付"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const norm = extractNormalizedSubscription(raw);
    const fpPassOrphan = norm.rules.find((r) => r.ruleKey === 1)
      ?.ruleFingerprint as RuleFingerprint;
    const fpHr04OverriddenOrphan = norm.rules.find((r) => r.ruleKey === 10)
      ?.ruleFingerprint as RuleFingerprint;

    // Human overrides HR-04 on key 10 (without allowOrphanPreKeyStep)
    h.decisions = {
      schemaVersion: 1,
      decisions: {
        [fpHr04OverriddenOrphan]: {
          decision: "APPROVE",
          overrideHardReject: true,
          ackReason: "verified wallet splash skip",
          decidedAt: "2026-12-12T12:00:00.000Z"
        }
      }
    };
    h.addSource({ sourceId: "gh:example-owner/adr05-sub", rawJson5: raw });

    let aiCallCount = 0;
    const mockAi: AiSuggestPluginPort = {
      id: "mock-ai",
      async reviewBatch() {
        aiCallCount += 1;
        return [];
      }
    };

    const r1 = await runAudit(h.createDeps({ aiSuggestPlugins: [mockAi] }));

    // In hard_only, BOTH orphan precursors stay PASS (non-blocking), get DEP_ORPHAN_PREKEY_STEP, and appear in pending-review.json for human awareness
    expect(r1.pool.sources[0]?.rules.some((r) => r.ruleFingerprint === fpPassOrphan)).toBe(true);
    expect(
      r1.pool.sources[0]?.rules.some((r) => r.ruleFingerprint === fpHr04OverriddenOrphan)
    ).toBe(true);
    expect(r1.pool.stats.advisoryReviewRulesCount).toBe(2);
    expect(r1.pending.items.map((i) => i.ruleFingerprint).sort()).toEqual(
      [fpPassOrphan, fpHr04OverriddenOrphan].sort()
    );
    for (const item of r1.pending.items) {
      expect(item.occurrences[0]?.dependencyWarnings).toContain(ErrorCode.DEP_ORPHAN_PREKEY_STEP);
    }

    // ADR-05: ZERO AI calls, ZERO advisoryCache writes, ZERO review-pack files!
    expect(aiCallCount).toBe(0);
    expect(h.advisoryCache).toBeNull();
    expect(r1.pending.reviewPackFiles).toEqual([]);
    expect(h.reviewPacks.size).toBe(0);

    // Exempt fpPassOrphan with allowOrphanPreKeyStep: true -> dismissed from advisory list
    h.decisions.decisions[fpPassOrphan] = {
      decision: "APPROVE",
      allowOrphanPreKeyStep: true,
      decidedAt: "2026-12-12T12:10:00.000Z"
    };
    const r2 = await runAudit(h.createDeps({ aiSuggestPlugins: [mockAi] }));
    expect(r2.pending.items.map((i) => i.ruleFingerprint)).toEqual([fpHr04OverriddenOrphan]);
    expect(aiCallCount).toBe(0);
  });

  it("off mode: enforces only HR-01/02/08/10 + Rule A REJECT + manual REJECT, skips HR-03..07/09/MR/Rule B/snapshots/AI, clears stale packs", async () => {
    const ws = makeTempDir();
    const ledgerStore = new DiskAuditLedgerStoreAdapter(ws);

    // Pre-seed a stale review-pack-01.md to verify savePendingReview prunes it in mode="off"
    await writeFileAtomic(path.join(ws, ".audit/review-pack-01.md"), "stale pack\n");

    const raw = `{
      id: 103,
      name: "OffModeSub",
      version: 1,
      globalGroups: [
        {
          key: 0,
          name: "GlobalSysOff",
          matchSystemApp: true,
          rules: [{ key: 1, matches: '[text="跳过"]' }]
        }
      ],
      apps: [
        {
          id: "com.android.settings",
          groups: [
            { key: 0, name: "SysPkg", rules: [{ key: 2, matches: '[text="跳过"]' }] }
          ]
        },
        {
          id: "com.example.demo",
          groups: [
            {
              key: 1,
              name: "OffCases",
              rules: [
                { key: 10, matches: '[text="确认支付"]' },
                { key: 11, position: { left: 10, top: 10 }, snapshotUrls: ["https://i.gkd.li/s.zip"], matches: '[text="跳过"]' },
                { key: 12, matches: '[text~="(a+)+b"]' },
                { key: 13, preKeys: [12], matches: '[text="关闭"]' },
                { key: 14, actionCd: 1, matches: '[text="跳过"]' },
                { key: 15, preKeys: [999], matches: '[text="跳过"]' },
                { key: 16, matches: 'FrameLayout > [text=' },
                { key: 17, matches: '[text="手动拒绝"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const norm = extractNormalizedSubscription(raw);
    const byKey = new Map(norm.rules.map((r) => [r.ruleKey, r.ruleFingerprint as RuleFingerprint]));

    // Write verified-sources + blob + policy(off) + decisions(APPROVE on 11, REJECT on 17)
    const rawBytes = new TextEncoder().encode(raw);
    const rawSha = sha256Hex(rawBytes);
    const blobRel = `.cache/discover/blobs/${rawSha}.json5`;
    await writeFileAtomic(path.join(ws, blobRel), rawBytes);
    await writeFileAtomic(
      path.join(ws, ".cache/discover/verified-sources.json"),
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-12-12T12:00:00.000Z",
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
            sourceId: "gh:example-owner/off-sub",
            tier: "pinned",
            kind: "original",
            resolvedUrl: "https://example.com/off/gkd.json5",
            mirrorUrls: [],
            locateLevel: 1,
            cachedBlobPath: blobRel,
            rawFileSha256: rawSha,
            byteSize: rawBytes.byteLength,
            subscriptionMeta: norm.meta,
            fingerprints: {
              contentHash: norm.contentHash,
              metadataHash: norm.metadataHash,
              totalRuleCount: norm.meta.validRuleCount,
              novelRuleCount: norm.meta.validRuleCount,
              novelAppCount: norm.appIds.length,
              novelGlobalRuleCount: norm.globalFingerprints.length,
              overlapRatio: 0,
              fingerprintIndexPath: `.cache/discover/fingerprints/${norm.contentHash}.json`
            },
            liveness: {
              status: "ALIVE",
              changeSignal: "FIRST_SEEN",
              changedSinceLastDiscover: true,
              lastSubstantiveChangeAt: null,
              emptyBumpStreak: 0,
              consecutiveFailures: 0,
              lastVerifiedAt: "2026-12-12T12:00:00.000Z"
            },
            federation: { hasFeedMeta: false, hop: 0, upstreams: [], cycleWarning: false }
          }
        ]
      })
    );
    await writeFileAtomic(
      path.join(ws, "config/audit-policy.json"),
      JSON.stringify({
        ...DEFAULT_AUDIT_POLICY,
        mode: "off",
        snapshots: { ...DEFAULT_AUDIT_POLICY.snapshots, verifySnapshots: true },
        aiSuggest: {
          ...DEFAULT_AUDIT_POLICY.aiSuggest,
          enabled: true,
          providers: [
            {
              id: "mock-ai",
              type: "openai_compatible",
              baseUrl: "https://api.example.com/v1",
              model: "mock-1",
              apiKeyEnv: "MOCK_AI_KEY"
            }
          ]
        }
      })
    );
    await ledgerStore.saveDecisions({
      schemaVersion: 1,
      decisions: {
        [mustGetFp(byKey, 11)]: { decision: "APPROVE", decidedAt: "2026-12-12T12:00:00.000Z" },
        [mustGetFp(byKey, 17)]: { decision: "REJECT", decidedAt: "2026-12-12T12:00:00.000Z" }
      }
    });

    let snapCalls = 0;
    let aiCalls = 0;
    const mockSnap: SnapshotVerifierPort = {
      async verifySnapshotUrl() {
        snapCalls += 1;
        return { urlSha256: sha256Hex("x"), status: "VERIFIED_MATCH", details: "ok" };
      }
    };
    const mockAi: AiSuggestPluginPort = {
      id: "mock-ai",
      async reviewBatch() {
        aiCalls += 1;
        return [];
      }
    };

    const res = await runAudit(
      createAuditDeps(ws, {
        silentLogger: true,
        snapshotVerifier: mockSnap,
        aiSuggestPlugins: [mockAi]
      })
    );

    expect(res.pool.policyMode).toBe("off");
    expect(res.pending.policyMode).toBe("off");
    expect(res.pending.pendingDisposition).toBe("ADVISORY");
    expect(res.pending.pendingCount).toBe(0);
    expect(res.pool.stats.reviewRulesCount).toBe(0);
    expect(res.pool.stats.advisoryReviewRulesCount).toBe(0);
    expect(snapCalls).toBe(0);
    expect(aiCalls).toBe(0);
    expect(existsSync(path.join(ws, ".audit/review-pack-01.md"))).toBe(false);

    // Keys 1 (HR-05), 2 (HR-03), 10 (HR-07), 11 (MR-04 + old APPROVE) all PASS with decisionSource="STATIC_AUTO"
    const passedFps = new Map(
      (res.pool.sources[0]?.rules ?? []).map((r) => [
        r.ruleFingerprint,
        r.auditProof.decisionSource
      ])
    );
    for (const k of [1, 2, 10, 11]) {
      expect(passedFps.get(mustGetFp(byKey, k)), `key ${k} should pass as STATIC_AUTO`).toBe(
        "STATIC_AUTO"
      );
    }

    // Keys 12 (HR-02), 13 (Rule A DEP_PREKEY_REJECTED), 14 (HR-08), 15 (HR-10), 16 (HR-01), 17 (manual REJECT) all REJECTED
    for (const k of [12, 13, 14, 15, 16, 17]) {
      const fp = mustGetFp(byKey, k);
      expect(passedFps.has(fp), `key ${k} should be rejected`).toBe(false);
      expect(res.report.rejectedRules.some((r) => r.ruleFingerprint === fp)).toBe(true);
    }
  });

  it("invalidates SemCache across consecutive strict -> hard_only -> off -> strict mode switches", async () => {
    const h = new InMemoryAuditHarness();
    const raw = `{
      id: 104,
      name: "SwitchSub",
      version: 1,
      apps: [{
        id: "com.example.demo",
        groups: [{
          key: 0,
          name: "G",
          activityIds: ".Main",
          rules: [
            { key: 1, position: { left: 10, top: 10 }, matches: '[text="跳过"]' },
            { key: 2, matches: '[text="确认支付"]' }
          ]
        }]
      }]
    }`;
    h.addSource({ sourceId: "gh:example-owner/switch-sub", rawJson5: raw });

    // 1) strict
    h.policy = makeDefaultTestPolicy({ mode: "strict" });
    const rStrict = await runAudit(h.createDeps());
    expect(rStrict.pool.stats.cachedReusedRulesCount).toBe(0);
    expect(rStrict.pool.stats.passedRulesCount).toBe(0);
    expect(rStrict.pool.stats.reviewRulesCount).toBe(1);
    expect(rStrict.pool.stats.rejectedRulesCount).toBe(1);
    expect(rStrict.pending.pendingDisposition).toBe("BLOCKING");

    // 2) hard_only -> cache miss
    h.policy = makeDefaultTestPolicy({ mode: "hard_only" });
    const rHard = await runAudit(h.createDeps());
    expect(rHard.pool.stats.cachedReusedRulesCount).toBe(0);
    expect(rHard.pool.stats.passedRulesCount).toBe(1);
    expect(rHard.pool.stats.reviewRulesCount).toBe(0);
    expect(rHard.pool.stats.advisoryReviewRulesCount).toBe(1);
    expect(rHard.pool.stats.rejectedRulesCount).toBe(1);
    expect(rHard.pending.pendingDisposition).toBe("ADVISORY");

    // 3) off -> cache miss
    h.policy = makeDefaultTestPolicy({ mode: "off" });
    const rOff = await runAudit(h.createDeps());
    expect(rOff.pool.stats.cachedReusedRulesCount).toBe(0);
    expect(rOff.pool.stats.passedRulesCount).toBe(2);
    expect(rOff.pool.stats.rejectedRulesCount).toBe(0);
    expect(rOff.pending.pendingCount).toBe(0);

    // 4) back to strict -> cache miss
    h.policy = makeDefaultTestPolicy({ mode: "strict" });
    const rStrict2 = await runAudit(h.createDeps());
    expect(rStrict2.pool.stats.cachedReusedRulesCount).toBe(0);
    expect(rStrict2.pool.stats.passedRulesCount).toBe(0);
    expect(rStrict2.pool.stats.reviewRulesCount).toBe(1);
    expect(rStrict2.pool.stats.rejectedRulesCount).toBe(1);
  });

  it("loads pre-upgrade LegacyAuditPoolV1 in 02_audit to preserve zero-PASS fuse without overwriting legacy pool", async () => {
    const ws = makeTempDir();
    const raw =
      '{ id: 105, name: "LegacySub", version: 1, apps: [{ id: "com.example.demo", groups: [{ key: 0, name: "G", activityIds: ".Main", rules: "[text=\\"跳过\\"]" }] }] }';
    const norm = extractNormalizedSubscription(raw);
    const rawSha = sha256Hex(raw);
    const r0 = norm.rules[0];
    if (!r0) throw new Error("Expected at least 1 normalized rule");

    // Write a pre-upgrade LegacyAuditPoolV1 (no policyMode, no advisoryReviewRulesCount)
    const legacyPool = LegacyAuditPoolV1Schema.parse({
      schemaVersion: 1,
      generatedAt: "2026-12-10T00:00:00.000Z",
      auditPolicyVersion: "v1:legacy1234567890",
      decisionsHash: sha256Hex("{}"),
      sensitivePackagesSnapshot: [],
      partialRun: false,
      warnings: [],
      stats: {
        inputSourcesCount: 1,
        totalRulesEvaluated: 1,
        passedRulesCount: 1,
        reviewRulesCount: 0,
        rejectedRulesCount: 0,
        humanOverriddenCount: 0,
        cachedReusedRulesCount: 0
      },
      sourceRiskSummaries: [],
      sources: [
        {
          sourceId: "gh:example-owner/legacy-sub",
          tier: "pinned",
          kind: "original",
          contentHash: norm.contentHash,
          rawFileSha256: rawSha,
          subscriptionMeta: { id: 105, name: "LegacySub", version: 1 },
          passedRuleCount: 1,
          rules: [
            {
              ruleFingerprint: r0.ruleFingerprint,
              scope: "app",
              sourceId: "gh:example-owner/legacy-sub",
              tier: "pinned",
              kind: "original",
              appId: "com.example.demo",
              groupKey: 0,
              groupName: "G",
              enable: true,
              normalizedRule: r0.normalizedRule,
              auditProof: {
                staticVerdict: "PASS",
                finalVerdict: "PASS",
                decisionSource: "STATIC_AUTO",
                overriddenByHuman: false,
                snapshotVerified: false,
                cachedFromLedger: false
              }
            }
          ]
        }
      ]
    });

    const poolPath = path.join(ws, ".cache/audit/audit-pool.json");
    const legacyText = `${JSON.stringify(legacyPool, null, 2)}\n`;
    await writeFileAtomic(poolPath, legacyText);

    // Corrupted blob causes 0 PASS -> MUST trigger ERR_ZERO_PASS_FUSE and keep legacy pool untouched!
    const blobRel = `.cache/discover/blobs/${rawSha}.json5`;
    await writeFileAtomic(path.join(ws, blobRel), "corrupted-blob");
    await writeFileAtomic(
      path.join(ws, ".cache/discover/verified-sources.json"),
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-12-12T12:00:00.000Z",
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
            sourceId: "gh:example-owner/legacy-sub",
            tier: "pinned",
            kind: "original",
            resolvedUrl: "https://example.com/legacy/gkd.json5",
            mirrorUrls: [],
            locateLevel: 1,
            cachedBlobPath: blobRel,
            rawFileSha256: rawSha,
            byteSize: 100,
            subscriptionMeta: norm.meta,
            fingerprints: {
              contentHash: norm.contentHash,
              metadataHash: norm.metadataHash,
              totalRuleCount: 1,
              novelRuleCount: 1,
              novelAppCount: 1,
              novelGlobalRuleCount: 0,
              overlapRatio: 0,
              fingerprintIndexPath: `.cache/discover/fingerprints/${norm.contentHash}.json`
            },
            liveness: {
              status: "ALIVE",
              changeSignal: "FIRST_SEEN",
              changedSinceLastDiscover: true,
              lastSubstantiveChangeAt: null,
              emptyBumpStreak: 0,
              consecutiveFailures: 0,
              lastVerifiedAt: "2026-12-12T12:00:00.000Z"
            },
            federation: { hasFeedMeta: false, hop: 0, upstreams: [], cycleWarning: false }
          }
        ]
      })
    );

    let caught: unknown;
    try {
      await runAudit(createAuditDeps(ws, { silentLogger: true }));
    } catch (err) {
      caught = err;
    }
    assertFatalError(caught, ErrorCode.ERR_ZERO_PASS_FUSE, ExitCode.SECURITY_OR_FUSE_ABORT);
    expect(readFileSync(poolPath, "utf8")).toBe(legacyText);
  });

  it("standalone 03_aggregate & refreshPoolCatalog reject legacy/stale audit-pool.json and accept POLICY_ADVISORY_PASS", async () => {
    const ws = makeTempDir();
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:example-owner/advisory-sub",
          tier: "pinned",
          kind: "original",
          decisionSource: "POLICY_ADVISORY_PASS",
          subscriptionObj: {
            id: 201,
            name: "AdvisorySub",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 0, name: "开屏广告", rules: '[text="跳过"]' }]
              }
            ]
          }
        }
      ]
    });

    // 1) Legacy pool on disk (no policyMode / no advisoryReviewRulesCount) fails closed in DiskReadonlyAuditPoolAdapter
    const legacyObj = structuredClone(pool) as Record<string, unknown>;
    delete legacyObj.policyMode;
    delete (legacyObj.stats as Record<string, unknown>).advisoryReviewRulesCount;
    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(legacyObj));

    const readonlyPool = new DiskReadonlyAuditPoolAdapter(ws);
    let legacyDiskErr: unknown;
    try {
      await readonlyPool.loadAuditPool();
    } catch (err) {
      legacyDiskErr = err;
    }
    assertFatalError(
      legacyDiskErr,
      ErrorCode.ERR_INVALID_AUDIT_POOL,
      ExitCode.INVALID_INPUT_OR_CONTRACT
    );
    expect((legacyDiskErr as Error).message).toContain("gkd-feed audit");

    // 2) Legacy pool passed via fake poolReader also fails closed in both runAggregate and refreshPoolCatalog
    const distStore = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { mode: "allowlist", allowlist: ["com.example.demo"] } })
    );
    const { deps: legacyFakeDeps } = makeFakeAggregateDeps({
      pool: legacyObj as unknown as AuditPoolOutput,
      distStore
    });
    for (const fn of [
      () => runAggregate(legacyFakeDeps),
      () => refreshPoolCatalog(legacyFakeDeps)
    ]) {
      let errCaught: unknown;
      try {
        await fn();
      } catch (err) {
        errCaught = err;
      }
      assertFatalError(
        errCaught,
        ErrorCode.ERR_INVALID_AUDIT_POOL,
        ExitCode.INVALID_INPUT_OR_CONTRACT
      );
    }

    // 3) Valid POLICY_ADVISORY_PASS pool passes when policy & decisions match
    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(pool));
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(
        makeDefaultSubscribeConfig({ apps: { mode: "allowlist", allowlist: ["com.example.demo"] } })
      )
    );
    const aggOk = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
    expect(aggOk.totalRules).toBe(1);

    // 4) Changing config/audit-policy.json makes pool stale -> rejected by runAggregate & refreshPoolCatalog
    await writeFileAtomic(
      path.join(ws, "config/audit-policy.json"),
      JSON.stringify({ ...DEFAULT_AUDIT_POLICY, mode: "strict" })
    );
    for (const fn of [
      () => runAggregate(createAggregateDeps(ws, { silentLogger: true })),
      () => refreshPoolCatalog(createAggregateDeps(ws, { silentLogger: true }))
    ]) {
      let stalePolicyErr: unknown;
      try {
        await fn();
      } catch (err) {
        stalePolicyErr = err;
      }
      assertFatalError(
        stalePolicyErr,
        ErrorCode.ERR_INVALID_AUDIT_POOL,
        ExitCode.INVALID_INPUT_OR_CONTRACT
      );
      expect((stalePolicyErr as Error).message).toContain("auditPolicyVersion");
    }

    // 5) Restore matching policy, change config/audit-decisions.json -> decisionsHash mismatch rejected
    await writeFileAtomic(
      path.join(ws, "config/audit-policy.json"),
      JSON.stringify({ ...DEFAULT_AUDIT_POLICY, mode: "hard_only" })
    );
    await writeFileAtomic(
      path.join(ws, "config/audit-decisions.json"),
      JSON.stringify({
        schemaVersion: 1,
        decisions: {
          ["a".repeat(64)]: { decision: "REJECT", decidedAt: "2026-12-12T12:00:00.000Z" }
        }
      })
    );
    for (const fn of [
      () => runAggregate(createAggregateDeps(ws, { silentLogger: true })),
      () => refreshPoolCatalog(createAggregateDeps(ws, { silentLogger: true }))
    ]) {
      let staleDecErr: unknown;
      try {
        await fn();
      } catch (err) {
        staleDecErr = err;
      }
      assertFatalError(
        staleDecErr,
        ErrorCode.ERR_INVALID_AUDIT_POOL,
        ExitCode.INVALID_INPUT_OR_CONTRACT
      );
      expect((staleDecErr as Error).message).toContain("decisionsHash");
    }
  });
});
