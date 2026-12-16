import type { Command } from "commander";
import {
  DiskAuditLedgerStoreAdapter,
  DiskCustomRuleStoreAdapter,
  DiskDiscoverStateStoreAdapter,
  DiskDistPublishStoreAdapter,
  readTextIfExists
} from "../../adapters/storage/index.js";
import {
  AuditReportSchema,
  CandidatesReportSchema,
  FeedMetaV1Schema,
  PoolCatalogOutputSchema,
  resolveWorkspacePaths
} from "../../contracts/index.js";
import { resolveSubscribedAppIds } from "../../domain/index.js";
import { summarizePendingReviewItems } from "../../stages/audit/index.js";
import { loadCurrentSubscriptionStateIfPresent } from "./subscription-state.js";

async function readJsonSafe<T>(absPath: string, parse: (data: unknown) => T): Promise<T | null> {
  const raw = await readTextIfExists(absPath);
  if (raw === null) return null;
  try {
    return parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function registerStatusCommand(program: Command, workspaceRoot: string): void {
  program
    .command("status")
    .description(
      "Show a read-only pipeline funnel summary (candidates -> pool -> subscribed -> published -> pending review)"
    )
    .option("--json", "Output JSON summary")
    .action(async (opts: { json?: boolean }) => {
      const paths = resolveWorkspacePaths(workspaceRoot);
      const discoverStore = new DiskDiscoverStateStoreAdapter(workspaceRoot);
      const auditStore = new DiskAuditLedgerStoreAdapter(workspaceRoot);
      const distStore = new DiskDistPublishStoreAdapter(workspaceRoot);
      const customStore = new DiskCustomRuleStoreAdapter(workspaceRoot);

      const [
        verifiedSources,
        candidatesReport,
        auditReport,
        pendingReview,
        poolCatalog,
        subscriptionState,
        customGlobals,
        feedMeta
      ] = await Promise.all([
        discoverStore.loadVerifiedSourcesIfPresent(),
        readJsonSafe(paths.discover.candidates, (d) => CandidatesReportSchema.parse(d)),
        readJsonSafe(paths.audit.report, (d) => AuditReportSchema.parse(d)),
        auditStore.loadPendingReviewIfPresent().catch(() => null),
        readJsonSafe(paths.aggregate.poolCatalog, (d) => PoolCatalogOutputSchema.parse(d)),
        loadCurrentSubscriptionStateIfPresent(workspaceRoot),
        customStore.listCustomGlobalFiles().catch(() => []),
        readJsonSafe(paths.dist.feedMeta, (d) => FeedMetaV1Schema.parse(d))
      ]);

      let prevDist: Awaited<ReturnType<DiskDistPublishStoreAdapter["readPreviousDist"]>> = null;
      let distError: string | null = null;
      try {
        prevDist = await distStore.readPreviousDist();
      } catch (err) {
        distError = err instanceof Error ? err.message : String(err);
      }

      const subscribeConfig = subscriptionState?.subscribeConfig ?? null;
      const customAppIds = subscriptionState ? [...subscriptionState.customAppIds] : [];
      const matcher = subscriptionState?.matcher ?? null;

      const candidateAppsForSub = new Set<string>();
      for (const a of poolCatalog?.apps ?? []) candidateAppsForSub.add(a.appId);
      for (const item of pendingReview?.items ?? []) {
        for (const occ of item.occurrences) {
          if (occ.appId) candidateAppsForSub.add(occ.appId);
        }
      }
      const subscribedSet = subscribeConfig
        ? resolveSubscribedAppIds(subscribeConfig, customAppIds, candidateAppsForSub)
        : new Set<string>();

      const pendingSummary = pendingReview
        ? summarizePendingReviewItems(pendingReview.items, subscribedSet)
        : null;

      const subscribedPoolApps = poolCatalog
        ? matcher
          ? poolCatalog.apps.filter((a) => matcher.isAppSubscribed(a.appId)).length
          : poolCatalog.apps.filter((a) => a.isSubscribed).length
        : 0;
      const catalogSnapshotSubscribedPoolApps = poolCatalog
        ? poolCatalog.apps.filter((a) => a.isSubscribed).length
        : null;

      const payload = {
        discover: verifiedSources
          ? {
              generatedAt: verifiedSources.generatedAt,
              mode: verifiedSources.discoverMode,
              partialRun: verifiedSources.partialRun,
              candidatesReported: candidatesReport?.items.length ?? null,
              ...verifiedSources.stats,
              warningsCount: verifiedSources.warnings.length
            }
          : null,
        audit: auditReport
          ? {
              generatedAt: auditReport.generatedAt,
              auditPolicyVersion: auditReport.auditPolicyVersion,
              staleDecisionCount: auditReport.staleDecisionCount,
              ...auditReport.stats,
              pending: pendingSummary
                ? {
                    totalCount: pendingSummary.totalCount,
                    globalCount: pendingSummary.globalCount,
                    appItemCount: pendingSummary.appItemCount,
                    distinctAppsCount: pendingSummary.distinctAppsCount,
                    subscribedAppItemCount: pendingSummary.subscribedAppItemCount,
                    reviewPackCount: pendingReview?.reviewPackFiles.length ?? 0,
                    topApps: pendingSummary.byApp.slice(0, 5)
                  }
                : null
            }
          : null,
        subscription: subscribeConfig
          ? {
              mode: subscribeConfig.apps.mode,
              allowlistCount: subscribeConfig.apps.allowlist.length,
              blocklistCount: subscribeConfig.apps.blocklist.length,
              globalRulesEnabled: subscribeConfig.globalRules.enabled,
              customAppFilesCount: customAppIds.length,
              customGlobalFilesCount: customGlobals.length,
              poolAppsCount: poolCatalog?.totalAppsCount ?? null,
              subscribedPoolAppsCount: poolCatalog ? subscribedPoolApps : null,
              catalogSnapshotSubscribedAppsCount: catalogSnapshotSubscribedPoolApps,
              globalGroupCandidatesCount: poolCatalog?.globalGroupCandidatesCount ?? null
            }
          : null,
        dist: prevDist
          ? {
              published: true,
              subscriptionId: prevDist.prevId,
              version: prevDist.prevVersion,
              ruleCount: prevDist.prevRuleCount,
              publishedAppsCount: feedMeta?.stats.appCount ?? null,
              feedMetaKind: feedMeta?.kind ?? null,
              feedMetaHop: feedMeta?.hop ?? null,
              feedMetaApps: feedMeta?.stats.appCount ?? null,
              feedMetaGlobalGroups: feedMeta?.stats.globalGroupCount ?? null
            }
          : {
              published: false,
              error: distError
            }
      };

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(payload)}\n`);
        return;
      }

      const lines: string[] = ["GKD Personal Feed Status:"];
      if (payload.discover) {
        lines.push(
          `- Discover (${payload.discover.mode}): probed=${payload.discover.totalProbed}, verified=${payload.discover.verifiedCount} (degraded=${payload.discover.degradedCachedCount}), redundant=${payload.discover.redundantSkippedCount}, dead=${payload.discover.deadCount}, pendingApproval=${payload.discover.pendingApprovalCount}${payload.discover.partialRun ? " [partialRun]" : ""}`
        );
      } else {
        lines.push("- Discover: not run yet");
      }

      if (payload.audit) {
        lines.push(
          `- Audit: evaluated=${payload.audit.totalRulesEvaluated}, PASS=${payload.audit.passedRulesCount}, REVIEW=${payload.audit.reviewRulesCount}, REJECT=${payload.audit.rejectedRulesCount} (cached=${payload.audit.cachedReusedRulesCount})`
        );
        if (payload.audit.pending) {
          lines.push(
            `- Pending Review: total=${payload.audit.pending.totalCount} (global=${payload.audit.pending.globalCount}, apps=${payload.audit.pending.appItemCount} across ${payload.audit.pending.distinctAppsCount} apps, subscribedApps=${payload.audit.pending.subscribedAppItemCount}, packs=${payload.audit.pending.reviewPackCount})`
          );
        }
      } else {
        lines.push("- Audit: not run yet");
      }

      if (payload.subscription) {
        lines.push(
          `- Pool & Subscription (current config: ${payload.subscription.mode}): poolApps=${payload.subscription.poolAppsCount ?? "n/a"}, subscribedApps=${payload.subscription.subscribedPoolAppsCount ?? "n/a"}, globalCandidates=${payload.subscription.globalGroupCandidatesCount ?? "n/a"}, customApps=${payload.subscription.customAppFilesCount}, customGlobals=${payload.subscription.customGlobalFilesCount}`
        );
      } else {
        lines.push("- Pool & Subscription: config/subscribe.json unavailable");
      }

      if (payload.dist.published) {
        lines.push(
          `- Published Dist (last aggregate): v${payload.dist.version} (id=${payload.dist.subscriptionId}), rules=${payload.dist.ruleCount}${payload.dist.publishedAppsCount !== null ? `, apps=${payload.dist.publishedAppsCount}` : ""}${payload.dist.feedMetaKind ? `, federation=${payload.dist.feedMetaKind}(hop=${payload.dist.feedMetaHop})` : ""}`
        );
      } else if ("error" in payload.dist && payload.dist.error) {
        lines.push(`- Published Dist: invalid (${payload.dist.error})`);
      } else {
        lines.push("- Published Dist: not published yet");
      }

      process.stdout.write(`${lines.join("\n")}\n`);
    });
}
