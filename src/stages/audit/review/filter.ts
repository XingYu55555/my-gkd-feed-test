import type { PendingReviewItem } from "../../../contracts/index.js";

export interface PendingReviewFilter {
  readonly appIds?: readonly string[];
  readonly scope?: "app" | "global";
  readonly subscribedAppIds?: ReadonlySet<string>;
  readonly mrCodes?: readonly string[];
  readonly query?: string;
  readonly limit?: number;
}

export interface PendingReviewAppSummary {
  readonly appId: string;
  readonly count: number;
  readonly isSubscribed: boolean;
}

export interface PendingReviewSummary {
  readonly totalCount: number;
  readonly globalCount: number;
  readonly appItemCount: number;
  readonly distinctAppsCount: number;
  readonly subscribedAppItemCount: number;
  readonly byApp: readonly PendingReviewAppSummary[];
  readonly byMrCode: Readonly<Record<string, number>>;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function collectItemMrCodes(item: PendingReviewItem): string[] {
  const codes = new Set<string>();
  for (const c of item.triggeredSemanticMrCodes) {
    codes.add(c);
  }
  for (const occ of item.occurrences) {
    for (const c of occ.triggeredMr08Codes) {
      codes.add(c);
    }
    for (const c of occ.dependencyWarnings) {
      codes.add(c);
    }
  }
  return [...codes].sort(compareAscii);
}

export function collectItemAppIds(item: PendingReviewItem): string[] {
  const apps = new Set<string>();
  for (const occ of item.occurrences) {
    if (occ.appId) {
      apps.add(occ.appId);
    }
  }
  return [...apps].sort(compareAscii);
}

export function filterPendingReviewItems(
  items: readonly PendingReviewItem[],
  filter: PendingReviewFilter = {}
): PendingReviewItem[] {
  const appIdSet =
    filter.appIds && filter.appIds.length > 0
      ? new Set(filter.appIds.map((a) => a.trim()).filter((a) => a.length > 0))
      : null;
  const mrCodeSet =
    filter.mrCodes && filter.mrCodes.length > 0
      ? new Set(filter.mrCodes.map((c) => c.trim().toUpperCase()).filter((c) => c.length > 0))
      : null;
  const queryLower =
    filter.query !== undefined && filter.query.trim().length > 0
      ? filter.query.trim().toLowerCase()
      : null;

  let filtered = items.filter((item) => {
    if (filter.scope !== undefined && item.scope !== filter.scope) {
      return false;
    }

    if (appIdSet && appIdSet.size > 0) {
      const hasMatchingApp = item.occurrences.some(
        (occ) => occ.appId !== undefined && appIdSet.has(occ.appId)
      );
      if (!hasMatchingApp) return false;
    }

    if (filter.subscribedAppIds !== undefined) {
      const hasSubscribedApp = item.occurrences.some(
        (occ) => occ.appId !== undefined && filter.subscribedAppIds?.has(occ.appId)
      );
      if (!hasSubscribedApp) return false;
    }

    if (mrCodeSet && mrCodeSet.size > 0) {
      const itemCodes = collectItemMrCodes(item);
      const matchesMr = itemCodes.some((c) => mrCodeSet.has(c.toUpperCase()));
      if (!matchesMr) return false;
    }

    if (queryLower !== null) {
      const inFingerprint = item.ruleFingerprint.toLowerCase().includes(queryLower);
      const inBehavior = item.behaviorSummary.toLowerCase().includes(queryLower);
      const inPredicates =
        item.targetPredicates.some((p) => p.toLowerCase().includes(queryLower)) ||
        item.contextPredicates.some((p) => p.toLowerCase().includes(queryLower));
      const inOccurrence = item.occurrences.some(
        (occ) =>
          (occ.appId ?? "").toLowerCase().includes(queryLower) ||
          occ.sourceId.toLowerCase().includes(queryLower) ||
          (occ.untrustedDisplayMeta.groupName ?? "").toLowerCase().includes(queryLower) ||
          (occ.untrustedDisplayMeta.ruleName ?? "").toLowerCase().includes(queryLower)
      );
      if (!inFingerprint && !inBehavior && !inPredicates && !inOccurrence) {
        return false;
      }
    }

    return true;
  });

  if (filter.limit !== undefined && filter.limit >= 0) {
    filtered = filtered.slice(0, filter.limit);
  }

  return filtered;
}

export function summarizePendingReviewItems(
  items: readonly PendingReviewItem[],
  subscribedAppIds?: ReadonlySet<string>
): PendingReviewSummary {
  let globalCount = 0;
  let appItemCount = 0;
  let subscribedAppItemCount = 0;
  const appCounts = new Map<string, number>();
  const mrCounts = new Map<string, number>();

  for (const item of items) {
    if (item.scope === "global") {
      globalCount += 1;
    } else {
      appItemCount += 1;
    }

    const itemApps = collectItemAppIds(item);
    let hitsSubscribed = false;
    for (const appId of itemApps) {
      appCounts.set(appId, (appCounts.get(appId) ?? 0) + 1);
      if (subscribedAppIds?.has(appId)) {
        hitsSubscribed = true;
      }
    }
    if (hitsSubscribed) {
      subscribedAppItemCount += 1;
    }

    for (const code of collectItemMrCodes(item)) {
      mrCounts.set(code, (mrCounts.get(code) ?? 0) + 1);
    }
  }

  const byApp: PendingReviewAppSummary[] = [...appCounts.entries()]
    .map(([appId, count]) => ({
      appId,
      count,
      isSubscribed: subscribedAppIds ? subscribedAppIds.has(appId) : false
    }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : compareAscii(a.appId, b.appId)));

  const byMrCode: Record<string, number> = {};
  for (const key of [...mrCounts.keys()].sort(compareAscii)) {
    const val = mrCounts.get(key);
    if (val !== undefined) {
      byMrCode[key] = val;
    }
  }

  return {
    totalCount: items.length,
    globalCount,
    appItemCount,
    distinctAppsCount: appCounts.size,
    subscribedAppItemCount,
    byApp,
    byMrCode
  };
}
