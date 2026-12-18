import {
  createClientKeyedSwrCache,
  createClientScopedRegistry,
  createKeyedSwrCache,
  createSwrResource,
  type KeyedSwrCache,
  type SwrResource,
} from "./client-swr-cache";
import type { MarketplaceSkillSummary, SkillDetail } from "./types";

export const SKILLS_PASSIVE_REFRESH_TTL_MS = 10_000;
export const SKILL_DETAIL_TTL_MS = 45_000;
export const MARKETPLACE_TRENDING_TTL_MS = 90_000;
export const MARKETPLACE_SEARCH_TTL_MS = 60_000;
export const MARKETPLACE_TRENDS_TTL_MS = 300_000;

export interface MarketplaceListEntry {
  inventory: string;
  skills: MarketplaceSkillSummary[];
}

interface TrendCacheEntry {
  values: number[];
  updatedAt: number;
}

export interface SkillsMarketplaceStore {
  readonly trending: SwrResource<MarketplaceListEntry>;
  readonly search: KeyedSwrCache<MarketplaceListEntry>;
  getTrendsSnapshot(): Record<string, number[]>;
  subscribeTrends(listener: () => void): () => void;
  getUnresolvedTrendIds(skillIds: string[]): string[];
  loadTrends(
    skillIds: string[],
    fetcher: (ids: string[]) => Promise<Record<string, number[]>>,
  ): Promise<void>;
  invalidateListings(): void;
  invalidateAll(): void;
}

function createSkillsMarketplaceStore(): SkillsMarketplaceStore {
  const trending = createSwrResource<MarketplaceListEntry>({
    ttlMs: MARKETPLACE_TRENDING_TTL_MS,
  });
  const search = createKeyedSwrCache<MarketplaceListEntry>({
    ttlMs: MARKETPLACE_SEARCH_TTL_MS,
    maxEntries: 32,
  });

  const trendEntries = new Map<string, TrendCacheEntry>();
  const pendingTrendIds = new Set<string>();
  const trendListeners = new Set<() => void>();
  let trendRevision = 0;
  let trendsSnapshot: Record<string, number[]> = {};

  const rebuildTrendsSnapshot = () => {
    const next: Record<string, number[]> = {};
    for (const [id, entry] of trendEntries) {
      next[id] = entry.values;
    }
    trendsSnapshot = next;
    for (const listener of [...trendListeners]) listener();
  };

  const isTrendFresh = (id: string, now: number): boolean => {
    const entry = trendEntries.get(id);
    return Boolean(entry && now - entry.updatedAt < MARKETPLACE_TRENDS_TTL_MS);
  };

  return {
    trending,
    search,
    getTrendsSnapshot: () => trendsSnapshot,
    subscribeTrends(listener: () => void) {
      trendListeners.add(listener);
      return () => {
        trendListeners.delete(listener);
      };
    },
    getUnresolvedTrendIds(skillIds: string[]): string[] {
      const now = Date.now();
      const missing: string[] = [];
      for (const id of skillIds) {
        if (!pendingTrendIds.has(id) && !isTrendFresh(id, now)) {
          missing.push(id);
        }
      }
      return missing;
    },
    async loadTrends(
      skillIds: string[],
      fetcher: (ids: string[]) => Promise<Record<string, number[]>>,
    ): Promise<void> {
      const unresolved = this.getUnresolvedTrendIds(skillIds);
      if (!unresolved.length) return;
      const revision = trendRevision;
      for (const id of unresolved) pendingTrendIds.add(id);
      try {
        const fetched = await fetcher(unresolved);
        if (revision !== trendRevision) return;
        const now = Date.now();
        for (const id of unresolved) {
          trendEntries.set(id, { values: fetched[id] ?? [], updatedAt: now });
        }
        rebuildTrendsSnapshot();
      } finally {
        for (const id of unresolved) pendingTrendIds.delete(id);
      }
    },
    invalidateListings() {
      trending.invalidate();
      search.invalidate();
    },
    invalidateAll() {
      trending.invalidate();
      search.invalidate();
      trendRevision += 1;
      pendingTrendIds.clear();
      for (const entry of trendEntries.values()) {
        entry.updatedAt = -Infinity;
      }
    },
  };
}

export const skillsMarketplaceCache = createClientScopedRegistry<SkillsMarketplaceStore>(
  () => createSkillsMarketplaceStore(),
  { onInvalidate: (store) => store.invalidateAll() },
);

export const skillDetailCache = createClientKeyedSwrCache<SkillDetail>({
  ttlMs: SKILL_DETAIL_TTL_MS,
  maxEntries: 64,
});

export function invalidateSkillsMarketplaceListings(client: object): void {
  skillsMarketplaceCache.peek(client)?.invalidateListings();
}

export function invalidateSkillDetails(client: object, name?: string): void {
  skillDetailCache.peek(client)?.invalidate(name);
}
