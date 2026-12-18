import {
  createClientScopedRegistry,
  createSwrResource,
  type SwrResource,
} from "./client-swr-cache";
import type { SettingsPayload } from "./types";

export const USAGE_FRESH_TTL_MS = 5_000;
const MAX_USAGE_SCOPES = 8;

export type UsagePayload = NonNullable<SettingsPayload["usage"]>;

export interface UsageScopeCache {
  readonly overview: SwrResource<UsagePayload>;
  readonly models: SwrResource<UsagePayload>;
  invalidate(): void;
}

interface UsageClientStore {
  getScope(scopeKey: string): UsageScopeCache;
  invalidate(): void;
}

function createUsageScopeCache(): UsageScopeCache {
  const overview = createSwrResource<UsagePayload>({ ttlMs: USAGE_FRESH_TTL_MS });
  const models = createSwrResource<UsagePayload>({ ttlMs: USAGE_FRESH_TTL_MS });
  return {
    overview,
    models,
    invalidate() {
      overview.invalidate();
      models.invalidate();
    },
  };
}

function createUsageClientStore(): UsageClientStore {
  const scopes = new Map<string, UsageScopeCache>();
  return {
    getScope(scopeKey: string): UsageScopeCache {
      const existing = scopes.get(scopeKey);
      if (existing) {
        scopes.delete(scopeKey);
        scopes.set(scopeKey, existing);
        return existing;
      }
      const created = createUsageScopeCache();
      scopes.set(scopeKey, created);
      if (scopes.size > MAX_USAGE_SCOPES) {
        const oldest = scopes.keys().next().value;
        if (oldest !== undefined) scopes.delete(oldest);
      }
      return created;
    },
    invalidate() {
      for (const scope of scopes.values()) scope.invalidate();
    },
  };
}

const usageRegistry = createClientScopedRegistry<UsageClientStore>(
  () => createUsageClientStore(),
  { onInvalidate: (store) => store.invalidate() },
);

export function getUsageScopeCache(client: object, timeZone: string | undefined, dayKey: string): UsageScopeCache {
  const scopeKey = `${timeZone ?? ""}::${dayKey}`;
  return usageRegistry.get(client).getScope(scopeKey);
}

export function invalidateUsageCache(client: object): void {
  usageRegistry.peek(client)?.invalidate();
}
