import {
  type AppId,
  type CandidatesReport,
  CandidatesReportSchema,
  type ChangeSignal,
  type DiscoverConfig,
  type DiscoverDeps,
  type DiscoverState,
  DiscoverStateSchema,
  ErrorCode,
  ExitCode,
  FatalError,
  type FingerprintIndex,
  FingerprintIndexSchema,
  type LocateLevel,
  type RepoSlug,
  type RuleFingerprint,
  type SafeRelPath,
  SafeRelPathSchema,
  type Sha256Hex,
  type SourceId,
  type SourceKind,
  type SourceTier,
  type VerifiedSource,
  type VerifiedSourcesOutput,
  VerifiedSourcesOutputSchema
} from "../../../contracts/index.js";
import type { LocateOutcome, RepoMetaSnapshot } from "../locate/locate-source.js";
import {
  checkSourcePolicyAgainstConfig,
  filterAllowedMirrors,
  isSelfIdentityUnresolved,
  requiresResolvedRepoIdentity,
  type SelfIdentityRef
} from "../utils.js";

type DiscoverStateSourceEntry = DiscoverState["sources"][SourceId];

interface PreparedCandidate {
  readonly sourceId: SourceId;
  readonly tier: SourceTier;
  readonly kind: SourceKind;
  readonly repo?: RepoSlug;
  readonly defaultBranch?: string;
  readonly resolvedUrl: string;
  readonly mirrorUrls: string[];
  readonly locateLevel: LocateLevel;
  readonly rawBytes: Uint8Array;
  readonly rawFileSha256: Sha256Hex;
  readonly byteSize: number;
  readonly subscriptionMeta: VerifiedSource["subscriptionMeta"];
  readonly contentHash: Sha256Hex;
  readonly metadataHash: Sha256Hex;
  readonly appIds: readonly AppId[];
  readonly ruleFingerprints: readonly RuleFingerprint[];
  readonly globalFingerprints: readonly RuleFingerprint[];
  readonly changeSignal: ChangeSignal;
  readonly changedSinceLastDiscover: boolean;
  readonly lastSubstantiveChangeAt: string | null;
  readonly emptyBumpStreak: number;
  readonly federation: VerifiedSource["federation"];
  readonly stars: number;
  readonly keepIfRedundant: boolean;
  readonly isApprovedDiscovered: boolean;
  readonly pinnedOrder?: number;
  readonly repoMetaEtag?: string;
  readonly repoMeta?: RepoMetaSnapshot;
}

interface NoveltyMetrics {
  readonly novelRuleCount: number;
  readonly novelAppCount: number;
  readonly novelGlobalRuleCount: number;
  readonly overlapRatio: number;
  readonly supersededBy: SourceId[];
}

function sortByRuleCountDescThenId<
  T extends { subscriptionMeta: { validRuleCount: number }; sourceId: SourceId }
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const diff = b.subscriptionMeta.validRuleCount - a.subscriptionMeta.validRuleCount;
    if (diff !== 0) return diff;
    return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;
  });
}

function buildStateRepoMetaPatch(
  repoMeta: RepoMetaSnapshot | undefined,
  repoMetaEtag: string | undefined
): Partial<Pick<DiscoverStateSourceEntry, "lastRepoMeta" | "repoMetaEtag">> {
  return {
    ...(repoMetaEtag !== undefined ? { repoMetaEtag } : {}),
    ...(repoMeta !== undefined
      ? {
          lastRepoMeta: {
            archived: repoMeta.archived,
            disabled: repoMeta.disabled,
            defaultBranch: repoMeta.defaultBranch,
            stars: repoMeta.stars,
            ...(repoMeta.pushedAt ? { pushedAt: repoMeta.pushedAt } : {})
          }
        }
      : {})
  };
}

function stripNonAcceptedCacheFields(entry: DiscoverStateSourceEntry): DiscoverStateSourceEntry {
  const cleaned: DiscoverStateSourceEntry = { ...entry };
  delete cleaned.lastCachedBlobPath;
  delete cleaned.lastRawFileSha256;
  delete cleaned.lastFingerprintIndexPath;
  delete cleaned.lastLivenessStatus;
  delete cleaned.lastResolvedUrl;
  delete cleaned.locateLevel;
  delete cleaned.etag;
  delete cleaned.lastModified;
  delete cleaned.lastVerifiedSummary;
  return cleaned;
}

export async function verifyAndRankOutcomes(params: {
  readonly outcomes: readonly LocateOutcome[];
  readonly preSkippedItems: CandidatesReport["items"];
  readonly config: DiscoverConfig;
  readonly selfIdentity: SelfIdentityRef;
  readonly state: DiscoverState;
  readonly prevState: DiscoverState | null;
  readonly prevVerifiedSources: VerifiedSourcesOutput | null;
  readonly deps: DiscoverDeps;
  readonly nowIso: string;
  readonly nowMs: number;
  readonly initialPartialRun: boolean;
  readonly runBudgetExhausted: boolean;
  readonly initialWarnings: string[];
}): Promise<{
  readonly output: VerifiedSourcesOutput;
  readonly candidates: CandidatesReport;
  readonly state: DiscoverState;
}> {
  const {
    outcomes,
    preSkippedItems,
    config,
    selfIdentity,
    state,
    prevState,
    prevVerifiedSources,
    deps,
    nowIso,
    nowMs,
    initialPartialRun,
    runBudgetExhausted,
    initialWarnings
  } = params;

  const warnings = [...initialWarnings];
  let partialRun = initialPartialRun;
  const candidateItems: CandidatesReport["items"] = [...preSkippedItems];
  const preparedList: PreparedCandidate[] = [];

  const selfIdentityAbortedByBudget =
    runBudgetExhausted &&
    (!selfIdentity.unresolvedErrorCode ||
      selfIdentity.unresolvedErrorCode === ErrorCode.BUDGET_EXHAUSTED);
  const unresolvedIdentityReasonCode = selfIdentityAbortedByBudget
    ? ErrorCode.BUDGET_EXHAUSTED
    : selfIdentity.unresolvedErrorCode &&
        selfIdentity.unresolvedErrorCode !== ErrorCode.BUDGET_EXHAUSTED
      ? selfIdentity.unresolvedErrorCode
      : "SELF_IDENTITY_UNRESOLVED";

  let deadCount = preSkippedItems.filter((i) => i.disposition === "DEAD").length;
  let redundantSkippedCount = 0;
  let pendingApprovalCount = 0;

  // 1. Stateless per-source 5-state classification
  for (const outcome of outcomes) {
    if (outcome.kind !== "skipped") {
      for (const w of outcome.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }
      if (outcome.rateLimitedFallback) {
        partialRun = true;
      }
    }

    const { candidate } = outcome;
    const prevSource = state.sources[candidate.sourceId];

    // State 1a: Policy skip from locate (SKIPPED_SELF / SKIPPED_MAX_HOP)
    if (outcome.kind === "skipped") {
      candidateItems.push({
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        ...(outcome.sourceKind ? { kind: outcome.sourceKind } : {}),
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        ...(candidate.primaryUrl ? { primaryUrl: candidate.primaryUrl } : {}),
        disposition: outcome.disposition,
        reasonCode: outcome.reasonCode,
        reasonDetail: outcome.reasonDetail
      });
      continue;
    }

    // Failed outcomes: policy block / terminal DEAD / budget or unresolved PROBE_ERROR / counted failure
    if (outcome.kind === "failed") {
      const errCode = outcome.error.code;
      const isBlacklist = errCode === ErrorCode.BLOCKED_BLACKLIST;
      const isTerminalDead = outcome.terminalDead;
      const isBudgetExhausted = outcome.budgetExhausted || errCode === ErrorCode.BUDGET_EXHAUSTED;
      const unresolvedSelfForTarget =
        isSelfIdentityUnresolved(selfIdentity) &&
        requiresResolvedRepoIdentity(
          {
            ...(candidate.repo ? { repo: candidate.repo } : {}),
            ...(candidate.primaryUrl ? { url: candidate.primaryUrl } : {})
          },
          config
        );

      if (isBudgetExhausted) {
        partialRun = true;
        if (!warnings.includes("DISCOVER_BUDGET_EXHAUSTED")) {
          warnings.push("DISCOVER_BUDGET_EXHAUSTED");
        }
      }
      if (unresolvedSelfForTarget) {
        partialRun = true;
        if (!warnings.includes("SELF_IDENTITY_UNRESOLVED")) {
          warnings.push("SELF_IDENTITY_UNRESOLVED");
        }
      }

      const prevFailures = prevSource?.consecutiveFailures ?? 0;
      const isExemptFromCounting =
        isBlacklist || (!isTerminalDead && (isBudgetExhausted || unresolvedSelfForTarget));
      const nextFailures = isExemptFromCounting ? prevFailures : prevFailures + 1;

      const isDead =
        !isBlacklist &&
        (isTerminalDead ||
          (!isBudgetExhausted &&
            !unresolvedSelfForTarget &&
            nextFailures >= config.limits.maxConsecutiveFailures));

      if (isDead) {
        deadCount += 1;
      }

      const disposition = isBlacklist ? "BLOCKED_BLACKLIST" : isDead ? "DEAD" : "PROBE_ERROR";
      const reasonCode =
        isBudgetExhausted && !isTerminalDead && !isBlacklist ? ErrorCode.BUDGET_EXHAUSTED : errCode;

      candidateItems.push({
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        ...(candidate.primaryUrl ? { primaryUrl: candidate.primaryUrl } : {}),
        disposition,
        reasonCode,
        reasonDetail: outcome.error.message
      });

      deps.logger.warn(
        `Discover ${disposition} for ${candidate.sourceId}: ${reasonCode} ${outcome.error.message}`
      );

      const existingEntry: DiscoverStateSourceEntry = prevSource ?? {
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        lastSubstantiveChangeAt: null,
        emptyBumpStreak: 0,
        consecutiveFailures: 0
      };

      const nextEntry: DiscoverStateSourceEntry = {
        ...existingEntry,
        tier: candidate.tier,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        consecutiveFailures: nextFailures,
        ...buildStateRepoMetaPatch(outcome.repoMeta, outcome.repoMetaEtag)
      };
      if (isDead || isBlacklist) {
        delete nextEntry.repoMetaEtag;
      }
      state.sources[candidate.sourceId] = nextEntry;
      continue;
    }

    // Fetched (HTTP 200 before deadline): check unresolved identity -> policy -> batch ranking
    if (
      isSelfIdentityUnresolved(selfIdentity) &&
      requiresResolvedRepoIdentity(
        {
          ...(candidate.repo ? { repo: candidate.repo } : {}),
          url: outcome.resolvedUrl,
          ...(outcome.federation.nodeId ? { nodeId: outcome.federation.nodeId } : {})
        },
        config
      )
    ) {
      partialRun = true;
      if (!warnings.includes("SELF_IDENTITY_UNRESOLVED")) {
        warnings.push("SELF_IDENTITY_UNRESOLVED");
      }
      candidateItems.push({
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        kind: outcome.sourceKind,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        primaryUrl: outcome.resolvedUrl,
        disposition: "PROBE_ERROR",
        reasonCode: unresolvedIdentityReasonCode,
        reasonDetail: selfIdentity.unresolvedErrorMessage
          ? `Self repository identity could not be verified (${selfIdentity.unresolvedErrorMessage}); refusing source inclusion`
          : "Self repository identity could not be verified; refusing source inclusion"
      });
      continue;
    }

    const fetchedPolicyViolation = checkSourcePolicyAgainstConfig({
      ...(candidate.repo ? { repo: candidate.repo } : {}),
      url: outcome.resolvedUrl,
      ...(outcome.federation.nodeId ? { nodeId: outcome.federation.nodeId } : {}),
      sourceKind: outcome.sourceKind,
      hop: outcome.federation.hop,
      config,
      selfIdentity
    });
    if (fetchedPolicyViolation !== null) {
      candidateItems.push({
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        kind: outcome.sourceKind,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        primaryUrl: outcome.resolvedUrl,
        disposition: fetchedPolicyViolation.kind,
        reasonCode: fetchedPolicyViolation.reasonCode,
        reasonDetail: fetchedPolicyViolation.reasonDetail
      });
      continue;
    }

    const { normalized } = outcome;
    let changeSignal: ChangeSignal;
    let lastSubstantiveChangeAt: string | null;
    let emptyBumpStreak: number;

    if (prevSource === undefined || prevSource.lastContentHash === undefined) {
      changeSignal = "FIRST_SEEN";
      lastSubstantiveChangeAt = null;
      emptyBumpStreak = 0;
    } else if (prevSource.lastContentHash !== normalized.contentHash) {
      changeSignal = "CONTENT_CHANGED";
      lastSubstantiveChangeAt = nowIso;
      emptyBumpStreak = 0;
    } else if (prevSource.lastRawVersion !== normalized.meta.version) {
      changeSignal = "EMPTY_BUMP";
      lastSubstantiveChangeAt = prevSource.lastSubstantiveChangeAt;
      emptyBumpStreak = prevSource.emptyBumpStreak + 1;
    } else {
      changeSignal = "UNCHANGED";
      lastSubstantiveChangeAt = prevSource.lastSubstantiveChangeAt;
      emptyBumpStreak = prevSource.emptyBumpStreak;
    }

    const changedSinceLastDiscover =
      changeSignal === "FIRST_SEEN" || changeSignal === "CONTENT_CHANGED";

    preparedList.push({
      sourceId: candidate.sourceId,
      tier: candidate.tier,
      kind: outcome.sourceKind,
      ...(candidate.repo ? { repo: candidate.repo } : {}),
      ...(outcome.defaultBranch ? { defaultBranch: outcome.defaultBranch } : {}),
      resolvedUrl: outcome.resolvedUrl,
      mirrorUrls: filterAllowedMirrors(outcome.mirrorUrls, config, selfIdentity),
      locateLevel: outcome.locateLevel,
      rawBytes: outcome.rawBytes,
      rawFileSha256: outcome.rawFileSha256,
      byteSize: outcome.rawBytes.byteLength,
      subscriptionMeta: normalized.meta,
      contentHash: normalized.contentHash,
      metadataHash: normalized.metadataHash,
      appIds: normalized.appIds,
      ruleFingerprints: normalized.ruleFingerprints,
      globalFingerprints: normalized.globalFingerprints,
      changeSignal,
      changedSinceLastDiscover,
      lastSubstantiveChangeAt,
      emptyBumpStreak,
      federation: outcome.federation,
      stars:
        outcome.repoMeta?.stars ??
        candidate.starsFromSearch ??
        prevSource?.lastRepoMeta?.stars ??
        0,
      keepIfRedundant: candidate.keepIfRedundant,
      isApprovedDiscovered: candidate.isApprovedDiscovered,
      ...(candidate.pinnedOrder !== undefined ? { pinnedOrder: candidate.pinnedOrder } : {}),
      ...(outcome.repoMetaEtag !== undefined ? { repoMetaEtag: outcome.repoMetaEtag } : {}),
      ...(outcome.repoMeta !== undefined ? { repoMeta: outcome.repoMeta } : {})
    });
  }

  // 2. Partition into 6 deterministic batches
  const batch1Pinned = preparedList
    .filter((p) => p.tier === "pinned")
    .sort((a, b) => (a.pinnedOrder ?? 0) - (b.pinnedOrder ?? 0));
  const batch2SeedsOriginal = sortByRuleCountDescThenId(
    preparedList.filter((p) => p.tier === "seeds" && p.kind === "original")
  );
  const batch3SeedsAggregator = sortByRuleCountDescThenId(
    preparedList.filter((p) => p.tier === "seeds" && p.kind === "aggregator")
  );
  const batch4ApprovedOriginal = sortByRuleCountDescThenId(
    preparedList.filter(
      (p) => p.tier === "discover" && p.isApprovedDiscovered && p.kind === "original"
    )
  );
  const batch4ApprovedAggregator = sortByRuleCountDescThenId(
    preparedList.filter(
      (p) => p.tier === "discover" && p.isApprovedDiscovered && p.kind === "aggregator"
    )
  );
  const batch5DiscoverOriginal = preparedList.filter(
    (p) => p.tier === "discover" && !p.isApprovedDiscovered && p.kind === "original"
  );
  const batch6DiscoverAggregator = preparedList.filter(
    (p) => p.tier === "discover" && !p.isApprovedDiscovered && p.kind === "aggregator"
  );

  // 3. Global dedup claiming sets
  const seenFingerprints = new Set<string>();
  const seenAppIds = new Set<string>();
  const seenGlobalFingerprints = new Set<string>();
  const fingerprintOwners = new Map<string, Set<SourceId>>();

  function measureNovelty(p: PreparedCandidate): NoveltyMetrics {
    let novelRuleCount = 0;
    const ownerSet = new Set<SourceId>();
    for (const fp of p.ruleFingerprints) {
      if (!seenFingerprints.has(fp)) {
        novelRuleCount += 1;
      } else {
        const owners = fingerprintOwners.get(fp);
        if (owners) {
          for (const owner of owners) ownerSet.add(owner);
        }
      }
    }

    let novelAppCount = 0;
    for (const appId of p.appIds) {
      if (!seenAppIds.has(appId)) novelAppCount += 1;
    }

    let novelGlobalRuleCount = 0;
    for (const gfp of p.globalFingerprints) {
      if (!seenGlobalFingerprints.has(gfp)) novelGlobalRuleCount += 1;
    }

    const total = p.subscriptionMeta.validRuleCount;
    const overlapRatio = total > 0 ? Math.max(0, Math.min(1, 1 - novelRuleCount / total)) : 0;

    return {
      novelRuleCount,
      novelAppCount,
      novelGlobalRuleCount,
      overlapRatio,
      supersededBy: [...ownerSet].sort()
    };
  }

  function claimIntoGlobalSets(p: PreparedCandidate): void {
    for (const fp of p.ruleFingerprints) {
      seenFingerprints.add(fp);
      let owners = fingerprintOwners.get(fp);
      if (!owners) {
        owners = new Set<SourceId>();
        fingerprintOwners.set(fp, owners);
      }
      owners.add(p.sourceId);
    }
    for (const appId of p.appIds) {
      seenAppIds.add(appId);
    }
    for (const gfp of p.globalFingerprints) {
      seenGlobalFingerprints.add(gfp);
    }
  }

  const pushRedundantItem = (
    p: PreparedCandidate,
    novelty: NoveltyMetrics,
    detail: string
  ): void => {
    redundantSkippedCount += 1;
    candidateItems.push({
      sourceId: p.sourceId,
      tier: p.tier,
      kind: p.kind,
      ...(p.repo ? { repo: p.repo } : {}),
      primaryUrl: p.resolvedUrl,
      disposition: "REDUNDANT",
      reasonCode: "REDUNDANT",
      reasonDetail: detail,
      ...(novelty.supersededBy.length > 0 ? { supersededBy: novelty.supersededBy } : {}),
      metrics: {
        stars: p.stars,
        validRuleCount: p.subscriptionMeta.validRuleCount,
        novelRuleCount: 0,
        novelAppCount: novelty.novelAppCount,
        overlapRatio: novelty.overlapRatio,
        lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
      }
    });
  };

  const accepted: Array<{ prepared: PreparedCandidate; novelty: NoveltyMetrics }> = [];

  // Batches 1..4
  for (const p of [
    ...batch1Pinned,
    ...batch2SeedsOriginal,
    ...batch3SeedsAggregator,
    ...batch4ApprovedOriginal,
    ...batch4ApprovedAggregator
  ]) {
    const novelty = measureNovelty(p);
    if (novelty.novelRuleCount === 0) {
      if (p.tier === "pinned" && p.keepIfRedundant) {
        warnings.push(`REDUNDANT_KEPT:${p.sourceId}`);
        claimIntoGlobalSets(p);
        accepted.push({ prepared: p, novelty });
      } else {
        pushRedundantItem(p, novelty, "All rules covered by higher-priority sources");
      }
      continue;
    }

    claimIntoGlobalSets(p);
    accepted.push({ prepared: p, novelty });
  }

  // Batches 5..6 (`discover`)
  if (config.discover.mode === "manual_approve") {
    for (const p of [...batch5DiscoverOriginal, ...batch6DiscoverAggregator]) {
      const novelty = measureNovelty(p);
      if (novelty.novelRuleCount === 0) {
        pushRedundantItem(p, novelty, "All rules covered by higher-priority sources");
      } else {
        pendingApprovalCount += 1;
        candidateItems.push({
          sourceId: p.sourceId,
          tier: p.tier,
          kind: p.kind,
          ...(p.repo ? { repo: p.repo } : {}),
          primaryUrl: p.resolvedUrl,
          disposition: "PENDING_APPROVAL",
          reasonCode: "PENDING_APPROVAL",
          reasonDetail: "Awaiting manual approval in config/sources.json approvedDiscovered",
          metrics: {
            stars: p.stars,
            validRuleCount: p.subscriptionMeta.validRuleCount,
            novelRuleCount: novelty.novelRuleCount,
            novelAppCount: novelty.novelAppCount,
            overlapRatio: novelty.overlapRatio,
            lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
          }
        });
      }
    }
  } else {
    const topN = config.discover.topN;
    let selectedDiscoverCount = 0;

    const runGreedyLayer = (layer: PreparedCandidate[]): void => {
      let pool = [...layer];
      while (pool.length > 0 && selectedDiscoverCount < topN) {
        const nextPool: PreparedCandidate[] = [];
        let bestCandidate: PreparedCandidate | null = null;
        let bestNovelty: NoveltyMetrics | null = null;
        let bestScore = Number.NEGATIVE_INFINITY;

        for (const p of pool) {
          const novelty = measureNovelty(p);
          if (novelty.novelRuleCount === 0) {
            pushRedundantItem(
              p,
              novelty,
              "All rules covered by higher-priority or already-selected sources"
            );
            continue;
          }

          nextPool.push(p);

          const thirtyDaysMs = 30 * 86_400_000;
          const freshnessBonus =
            p.lastSubstantiveChangeAt !== null &&
            nowMs - Date.parse(p.lastSubstantiveChangeAt) <= thirtyDaysMs
              ? 10
              : 0;
          const score =
            novelty.novelAppCount * 50 +
            novelty.novelGlobalRuleCount * 10 +
            novelty.novelRuleCount * 1.0 +
            freshnessBonus +
            Math.log10(Math.max(0, p.stars) + 1) * 3 -
            Math.min(p.emptyBumpStreak, 10) * 5;

          if (
            bestCandidate === null ||
            score > bestScore ||
            (score === bestScore && p.sourceId < bestCandidate.sourceId)
          ) {
            bestCandidate = p;
            bestNovelty = novelty;
            bestScore = score;
          }
        }

        if (!bestCandidate || !bestNovelty) {
          pool = [];
          break;
        }

        claimIntoGlobalSets(bestCandidate);
        accepted.push({ prepared: bestCandidate, novelty: bestNovelty });
        selectedDiscoverCount += 1;
        pool = nextPool.filter((c) => c.sourceId !== bestCandidate.sourceId);
      }

      for (const p of pool) {
        const novelty = measureNovelty(p);
        if (novelty.novelRuleCount === 0) {
          pushRedundantItem(
            p,
            novelty,
            "All rules covered by higher-priority or already-selected sources"
          );
        } else {
          candidateItems.push({
            sourceId: p.sourceId,
            tier: p.tier,
            kind: p.kind,
            ...(p.repo ? { repo: p.repo } : {}),
            primaryUrl: p.resolvedUrl,
            disposition: "OVER_QUOTA",
            reasonCode: "OVER_QUOTA",
            reasonDetail: `Exceeded discover.topN (${topN}) quota`,
            metrics: {
              stars: p.stars,
              validRuleCount: p.subscriptionMeta.validRuleCount,
              novelRuleCount: novelty.novelRuleCount,
              novelAppCount: novelty.novelAppCount,
              overlapRatio: novelty.overlapRatio,
              lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
            }
          });
        }
      }
    };

    runGreedyLayer(batch5DiscoverOriginal);
    runGreedyLayer(batch6DiscoverAggregator);
  }

  // 4. Whole-round zero-alive circuit breaker BEFORE any disk writes or GC
  const hadPreviousVerifiedSources =
    (prevState?.lastVerifiedSourceIds.length ?? 0) > 0 ||
    (prevVerifiedSources?.sources.length ?? 0) > 0;
  if (accepted.length === 0 && hadPreviousVerifiedSources) {
    if (isSelfIdentityUnresolved(selfIdentity) && selfIdentityAbortedByBudget) {
      throw new FatalError(
        ErrorCode.BUDGET_EXHAUSTED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        "Self repository identity could not be resolved before budget exhaustion; refusing to overwrite previous verified sources"
      );
    }
    if (isSelfIdentityUnresolved(selfIdentity)) {
      const nonBudgetFuseCode =
        selfIdentity.unresolvedErrorCode &&
        selfIdentity.unresolvedErrorCode !== ErrorCode.BUDGET_EXHAUSTED
          ? selfIdentity.unresolvedErrorCode
          : ErrorCode.ERR_ZERO_ALIVE_FUSE;
      throw new FatalError(
        nonBudgetFuseCode,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        selfIdentity.unresolvedErrorMessage
          ? `Self repository identity could not be resolved (SELF_IDENTITY_UNRESOLVED: ${selfIdentity.unresolvedErrorMessage}); refusing to overwrite previous verified sources`
          : "Self repository identity could not be resolved (SELF_IDENTITY_UNRESOLVED); refusing to overwrite previous verified sources"
      );
    }
    throw new FatalError(
      ErrorCode.ERR_ZERO_ALIVE_FUSE,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      "Zero alive sources remain while previous run had verified sources; refusing to overwrite"
    );
  }

  // 5. Build & pre-validate all output records BEFORE writing blobs or running GC
  const buildPersistedRecords = (
    resolvedPaths: ReadonlyArray<{
      readonly cachedBlobPath: SafeRelPath;
      readonly fingerprintIndexPath: SafeRelPath;
      readonly fpIndex: FingerprintIndex;
    }>
  ): {
    readonly output: VerifiedSourcesOutput;
    readonly candidates: CandidatesReport;
    readonly nextState: DiscoverState;
  } => {
    const nextState: DiscoverState = {
      ...state,
      sources: { ...state.sources }
    };
    const nextCandidateItems: CandidatesReport["items"] = [...candidateItems];
    const verifiedSources: VerifiedSource[] = [];
    const acceptedIdSet = new Set<SourceId>();

    for (let i = 0; i < accepted.length; i += 1) {
      const entry = accepted[i];
      const pathInfo = resolvedPaths[i];
      if (!entry || !pathInfo) continue;
      const { prepared: p, novelty } = entry;
      const { cachedBlobPath, fingerprintIndexPath } = pathInfo;
      acceptedIdSet.add(p.sourceId);

      verifiedSources.push({
        sourceId: p.sourceId,
        tier: p.tier,
        kind: p.kind,
        ...(p.repo ? { repo: p.repo } : {}),
        ...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
        resolvedUrl: p.resolvedUrl,
        mirrorUrls: p.mirrorUrls,
        locateLevel: p.locateLevel,
        cachedBlobPath,
        rawFileSha256: p.rawFileSha256,
        byteSize: p.byteSize,
        subscriptionMeta: p.subscriptionMeta,
        fingerprints: {
          contentHash: p.contentHash,
          metadataHash: p.metadataHash,
          totalRuleCount: p.subscriptionMeta.validRuleCount,
          novelRuleCount: novelty.novelRuleCount,
          novelAppCount: novelty.novelAppCount,
          novelGlobalRuleCount: novelty.novelGlobalRuleCount,
          overlapRatio: novelty.overlapRatio,
          fingerprintIndexPath
        },
        liveness: {
          status: "ALIVE",
          changeSignal: p.changeSignal,
          changedSinceLastDiscover: p.changedSinceLastDiscover,
          lastSubstantiveChangeAt: p.lastSubstantiveChangeAt,
          emptyBumpStreak: p.emptyBumpStreak,
          consecutiveFailures: 0,
          lastVerifiedAt: nowIso
        },
        federation: p.federation
      });

      nextCandidateItems.push({
        sourceId: p.sourceId,
        tier: p.tier,
        kind: p.kind,
        ...(p.repo ? { repo: p.repo } : {}),
        primaryUrl: p.resolvedUrl,
        disposition: "INCLUDED",
        reasonCode: "INCLUDED",
        reasonDetail: `Verified ${p.tier} source`,
        metrics: {
          stars: p.stars,
          validRuleCount: p.subscriptionMeta.validRuleCount,
          novelRuleCount: novelty.novelRuleCount,
          novelAppCount: novelty.novelAppCount,
          overlapRatio: novelty.overlapRatio,
          lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
        }
      });

      nextState.sources[p.sourceId] = {
        sourceId: p.sourceId,
        tier: p.tier,
        ...(p.repo ? { repo: p.repo } : {}),
        ...buildStateRepoMetaPatch(p.repoMeta, p.repoMetaEtag),
        lastResolvedUrl: p.resolvedUrl,
        locateLevel: p.locateLevel,
        lastRawVersion: p.subscriptionMeta.version,
        lastContentHash: p.contentHash,
        lastMetadataHash: p.metadataHash,
        lastSubstantiveChangeAt: p.lastSubstantiveChangeAt,
        emptyBumpStreak: p.emptyBumpStreak,
        consecutiveFailures: 0,
        lastLivenessStatus: "ALIVE",
        lastCachedBlobPath: cachedBlobPath,
        lastRawFileSha256: p.rawFileSha256,
        lastFingerprintIndexPath: fingerprintIndexPath,
        lastVerifiedSummary: {
          tier: p.tier,
          kind: p.kind,
          ...(p.repo ? { repo: p.repo } : {}),
          ...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
          resolvedUrl: p.resolvedUrl,
          mirrorUrls: p.mirrorUrls,
          locateLevel: p.locateLevel,
          byteSize: p.byteSize,
          subscriptionMeta: p.subscriptionMeta,
          contentHash: p.contentHash,
          metadataHash: p.metadataHash,
          totalRuleCount: p.subscriptionMeta.validRuleCount,
          federation: p.federation
        }
      };
    }

    // Full nextState.sources cleanup: only accepted entries keep cache paths & verified summary;
    // all other entries clear cache fields while preserving lightweight observation history.
    for (const sid of Object.keys(nextState.sources)) {
      if (acceptedIdSet.has(sid as SourceId)) continue;
      const entry = nextState.sources[sid as SourceId];
      if (entry) {
        nextState.sources[sid as SourceId] = stripNonAcceptedCacheFields(entry);
      }
    }

    nextState.lastSuccessfulRunAt = nowIso;
    nextState.lastVerifiedSourceIds = verifiedSources.map((s) => s.sourceId);

    const output: VerifiedSourcesOutput = {
      schemaVersion: 1,
      generatedAt: nowIso,
      discoverMode: config.discover.mode,
      partialRun,
      warnings,
      stats: {
        totalProbed: outcomes.length + preSkippedItems.length,
        verifiedCount: verifiedSources.length,
        changedSinceLastDiscoverCount: verifiedSources.filter(
          (s) => s.liveness.changedSinceLastDiscover
        ).length,
        degradedCachedCount: 0,
        redundantSkippedCount,
        deadCount,
        pendingApprovalCount
      },
      sources: verifiedSources
    };

    const candidates: CandidatesReport = {
      schemaVersion: 1,
      generatedAt: nowIso,
      items: nextCandidateItems
    };

    return { output, candidates, nextState };
  };

  // Preflight schema validation before ANY blob writes or destructive orphan pruning
  const preflightPaths = accepted.map(({ prepared: p }) => {
    const fpIndex = FingerprintIndexSchema.parse({
      schemaVersion: 1,
      contentHash: p.contentHash,
      appIds: [...p.appIds],
      ruleFingerprints: [...p.ruleFingerprints],
      globalFingerprints: [...p.globalFingerprints]
    });
    return {
      cachedBlobPath: SafeRelPathSchema.parse(`.cache/discover/blobs/${p.rawFileSha256}.json5`),
      fingerprintIndexPath: SafeRelPathSchema.parse(
        `.cache/discover/fingerprints/${p.contentHash}.json`
      ),
      fpIndex
    };
  });

  const preflightRecords = buildPersistedRecords(preflightPaths);
  VerifiedSourcesOutputSchema.parse(preflightRecords.output);
  CandidatesReportSchema.parse(preflightRecords.candidates);
  DiscoverStateSchema.parse(preflightRecords.nextState);

  // 6. Always write blobs (self-healing on disk corruption) & fingerprint indexes for accepted sources
  const persistedPaths: Array<{
    readonly cachedBlobPath: SafeRelPath;
    readonly fingerprintIndexPath: SafeRelPath;
    readonly fpIndex: FingerprintIndex;
  }> = [];

  for (let i = 0; i < accepted.length; i += 1) {
    const entry = accepted[i];
    const preflight = preflightPaths[i];
    if (!entry || !preflight) continue;
    const { prepared: p } = entry;

    const cachedBlobPath = await deps.blobStore.writeBlob(p.rawBytes, p.rawFileSha256);
    const fingerprintIndexPath = await deps.blobStore.writeFingerprintIndex(preflight.fpIndex);

    persistedPaths.push({
      cachedBlobPath,
      fingerprintIndexPath,
      fpIndex: preflight.fpIndex
    });
  }

  const finalRecords = buildPersistedRecords(persistedPaths);
  const validatedOutput = VerifiedSourcesOutputSchema.parse(finalRecords.output);
  const validatedCandidates = CandidatesReportSchema.parse(finalRecords.candidates);
  const validatedState = DiscoverStateSchema.parse(finalRecords.nextState);

  // Sequential saves FIRST; single-set GC ONLY after all three saves succeed
  await deps.stateStore.saveVerifiedSources(validatedOutput);
  await deps.stateStore.saveCandidatesReport(validatedCandidates);
  await deps.stateStore.saveState(validatedState);

  const keepBlobPaths = new Set<string>();
  const keepFingerprintPaths = new Set<string>();
  for (const source of validatedOutput.sources) {
    keepBlobPaths.add(source.cachedBlobPath);
    keepFingerprintPaths.add(source.fingerprints.fingerprintIndexPath);
  }
  await deps.blobStore.pruneOrphans(keepBlobPaths, keepFingerprintPaths);

  return { output: validatedOutput, candidates: validatedCandidates, state: validatedState };
}
