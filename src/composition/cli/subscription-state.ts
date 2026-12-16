import {
  DiskCustomRuleStoreAdapter,
  DiskDistPublishStoreAdapter
} from "../../adapters/storage/index.js";
import type { SubscribeConfig } from "../../contracts/index.js";
import {
  createSubscriptionMatcher,
  resolveSubscribedAppIds,
  type SubscriptionMatcher
} from "../../domain/index.js";

export interface LoadedSubscriptionState {
  readonly subscribeConfig: SubscribeConfig;
  readonly customAppIds: ReadonlySet<string>;
  readonly matcher: SubscriptionMatcher;
}

export async function loadCurrentSubscriptionState(
  workspaceRoot: string
): Promise<LoadedSubscriptionState> {
  const distStore = new DiskDistPublishStoreAdapter(workspaceRoot);
  const customStore = new DiskCustomRuleStoreAdapter(workspaceRoot);
  const [subscribeConfig, customFiles] = await Promise.all([
    distStore.loadSubscribeConfig(),
    customStore.listCustomAppFiles()
  ]);
  const customAppIds = new Set(customFiles.map((f) => f.baseName));
  const matcher = createSubscriptionMatcher(subscribeConfig, customAppIds);
  return { subscribeConfig, customAppIds, matcher };
}

export async function loadCurrentSubscriptionStateIfPresent(
  workspaceRoot: string
): Promise<LoadedSubscriptionState | null> {
  try {
    return await loadCurrentSubscriptionState(workspaceRoot);
  } catch {
    return null;
  }
}

export async function resolveSubscribedAppIdSet(
  workspaceRoot: string,
  candidateAppIds: readonly string[]
): Promise<Set<string>> {
  const { subscribeConfig, customAppIds } = await loadCurrentSubscriptionState(workspaceRoot);
  return resolveSubscribedAppIds(subscribeConfig, customAppIds, candidateAppIds);
}
