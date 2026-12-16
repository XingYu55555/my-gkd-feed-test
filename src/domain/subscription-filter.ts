import type { SubscribeConfig } from "../contracts/index.js";

export interface SubscriptionMatcher {
  readonly mode: SubscribeConfig["apps"]["mode"];
  isAppSubscribed(appId: string): boolean;
}

export function createSubscriptionMatcher(
  subscribe: Pick<SubscribeConfig, "apps">,
  customAppIds: Iterable<string> = []
): SubscriptionMatcher {
  const allowSet = new Set<string>(subscribe.apps.allowlist);
  const blockSet = new Set<string>(subscribe.apps.blocklist);
  const customSet = new Set<string>(customAppIds);
  const mode = subscribe.apps.mode;

  return {
    mode,
    isAppSubscribed(appId: string): boolean {
      if (mode === "allowlist") {
        return allowSet.has(appId) || customSet.has(appId);
      }
      return !blockSet.has(appId);
    }
  };
}

export function resolveSubscribedAppIds(
  subscribe: Pick<SubscribeConfig, "apps">,
  customAppIds: Iterable<string>,
  candidateAppIds: Iterable<string>
): Set<string> {
  const matcher = createSubscriptionMatcher(subscribe, customAppIds);
  const result = new Set<string>();
  if (matcher.mode === "allowlist") {
    for (const id of subscribe.apps.allowlist) {
      result.add(id);
    }
    for (const id of customAppIds) {
      result.add(id);
    }
    return result;
  }

  for (const id of candidateAppIds) {
    if (matcher.isAppSubscribed(id)) {
      result.add(id);
    }
  }
  for (const id of customAppIds) {
    if (matcher.isAppSubscribed(id)) {
      result.add(id);
    }
  }
  return result;
}
