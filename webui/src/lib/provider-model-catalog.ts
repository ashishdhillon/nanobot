import { fetchProviderModels } from "@/lib/api";
import { registerClientCacheInvalidator } from "@/lib/client-swr-cache";
import type { ProviderModelsPayload, SettingsPayload } from "@/lib/types";

export const PROVIDER_MODEL_CATALOG_TTL_MS = 30_000;

type TokenSource = string | (() => string);
const readToken = (source: TokenSource): string => (typeof source === "function" ? source() : source);

interface CatalogSnapshot {
  payload: ProviderModelsPayload | null;
  pending: boolean;
  failed: boolean;
}

export function isCatalogAvailable(payload: ProviderModelsPayload | null): boolean {
  return payload?.status === "available" && payload.error_kind !== "auth_required";
}

function catalogFailed(payload: ProviderModelsPayload): boolean {
  return payload.status === "error" || payload.status === "auth_error" || Boolean(payload.error_kind)
    || payload.source === "stale" || payload.source === "fallback";
}

function stableJson(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`);
  return `{${entries.join(",")}}`;
}

export function providerModelCatalogSignature(
  providerRow: SettingsPayload["providers"][number] | undefined,
): string {
  if (!providerRow) return "";
  return JSON.stringify([
    providerRow.name,
    providerRow.configured,
    providerRow.auth_type ?? "",
    providerRow.api_base ?? "",
    providerRow.api_key_hint ?? "",
    providerRow.use_proxy ?? null,
    stableJson(providerRow.extra_headers),
    stableJson(providerRow.extra_query),
    providerRow.region ?? "",
    providerRow.profile ?? "",
    providerRow.model_catalog ?? "",
    providerRow.api ?? "",
  ]);
}

function createCatalog(tokenSource: TokenSource, provider: string, ttlMs = 0) {
  let snapshot: CatalogSnapshot = { payload: null, pending: false, failed: false };
  let updatedAt = -Infinity;
  let revision = 0;
  let request: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach((listener) => listener());

  const isFresh = () => (
    ttlMs > 0
    && isCatalogAvailable(snapshot.payload)
    && !snapshot.failed
    && Date.now() - updatedAt < ttlMs
  );

  const load = (refresh = false): Promise<void> => {
    if (!refresh && isFresh()) return Promise.resolve();
    if (request) return request;
    const reqRevision = revision;
    snapshot = { ...snapshot, pending: true };
    publish();
    const currentRequest = fetchProviderModels(readToken(tokenSource), provider, "", { refresh })
      .then((payload) => {
        if (reqRevision !== revision) return;
        const retainCatalog = payload.status === "error"
          && payload.error_kind !== "auth_required" && isCatalogAvailable(snapshot.payload);
        const failed = catalogFailed(payload);
        if (!failed && isCatalogAvailable(payload)) {
          updatedAt = Date.now();
        } else if (!retainCatalog) {
          updatedAt = -Infinity;
        }
        snapshot = {
          payload: retainCatalog ? snapshot.payload : payload,
          pending: true,
          failed,
        };
      }, () => {
        if (reqRevision !== revision) return;
        snapshot = { ...snapshot, failed: true };
      })
      .finally(() => {
        if (request === currentRequest) request = null;
        if (reqRevision !== revision) return;
        snapshot = { ...snapshot, pending: false };
        publish();
      });
    request = currentRequest;
    return currentRequest;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    load,
    invalidate: () => {
      revision += 1;
      updatedAt = -Infinity;
      request = null;
      if (snapshot.pending) {
        snapshot = { ...snapshot, pending: false };
        publish();
      }
    },
  };
}

export type ProviderModelCatalog = ReturnType<typeof createCatalog>;

// Legacy fallback for standalone pickers without a ClientProvider.
const revisionCatalogs = new WeakMap<object, Map<string, ProviderModelCatalog>>();

export function getProviderModelCatalog(
  revision: object,
  token: TokenSource,
  provider: string,
): ProviderModelCatalog {
  let entries = revisionCatalogs.get(revision);
  if (!entries) {
    entries = new Map();
    revisionCatalogs.set(revision, entries);
  }
  const key = JSON.stringify([typeof token === "string" ? token : null, provider]);
  let catalog = entries.get(key);
  if (!catalog) {
    catalog = createCatalog(token, provider, 0);
    entries.set(key, catalog);
  }
  return catalog;
}

interface ClientProviderCatalogStore {
  entries: Map<string, { provider: string; catalog: ProviderModelCatalog }>;
  generation: number;
  providerGenerations: Map<string, number>;
  listeners: Set<() => void>;
}

const clientCatalogs = new WeakMap<object, ClientProviderCatalogStore>();

function getClientCatalogStore(client: object): ClientProviderCatalogStore {
  let store = clientCatalogs.get(client);
  if (store) return store;
  store = {
    entries: new Map(),
    generation: 0,
    providerGenerations: new Map(),
    listeners: new Set(),
  };
  clientCatalogs.set(client, store);
  registerClientCacheInvalidator(client, () => {
    invalidateProviderModelCatalog(client);
  });
  return store;
}

export function getClientProviderModelCatalog(
  client: object,
  token: TokenSource,
  provider: string,
  signature: string,
): ProviderModelCatalog {
  const store = getClientCatalogStore(client);
  const providerGeneration = store.providerGenerations.get(provider) ?? 0;
  const key = JSON.stringify([
    typeof token === "string" ? token : null,
    provider,
    signature,
    providerGeneration,
  ]);
  let existing = store.entries.get(key);
  if (!existing) {
    existing = {
      provider,
      catalog: createCatalog(token, provider, PROVIDER_MODEL_CATALOG_TTL_MS),
    };
    store.entries.set(key, existing);
  }
  return existing.catalog;
}

/**
 * Invalidate cached provider model catalogs for `client`.
 * - Passing `provider` drops that provider's entries (clearing `auth_required` after re-login).
 * - Omitting `provider` marks all entries stale (retaining healthy lists for SWR on reconnect/proxy change).
 */
export function invalidateProviderModelCatalog(client: object, provider?: string): void {
  const store = clientCatalogs.get(client);
  if (!store) return;
  if (provider) {
    store.providerGenerations.set(provider, (store.providerGenerations.get(provider) ?? 0) + 1);
    for (const [key, entry] of store.entries) {
      if (entry.provider === provider) {
        entry.catalog.invalidate();
        store.entries.delete(key);
      }
    }
  } else {
    store.generation += 1;
    for (const entry of store.entries.values()) {
      entry.catalog.invalidate();
    }
  }
  for (const listener of [...store.listeners]) listener();
}

export function subscribeProviderModelCatalogInvalidation(
  client: object,
  listener: () => void,
): () => void {
  const store = getClientCatalogStore(client);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getProviderModelCatalogGeneration(client: object, provider: string): number {
  const store = clientCatalogs.get(client);
  if (!store) return 0;
  return (store.providerGenerations.get(provider) ?? 0) + store.generation * 1_000_000;
}

export function codexModelKey(model: string) {
  return model.trim().toLowerCase().replace(/^openai[-_]codex\//, "");
}

function catalogModel(payload: ProviderModelsPayload | null, model: string) {
  if (payload?.provider === "openai_codex") {
    const key = codexModelKey(model);
    return payload.models.find((entry) => codexModelKey(entry.id) === key);
  }
  return payload?.models.find((entry) => entry.id === model);
}

export function codexUltrafastSupported(payload: ProviderModelsPayload | null, model: string, fallback?: boolean) {
  const row = catalogModel(payload, model);
  return row ? row.supports_ultrafast === true : fallback;
}

/** Shared recommendations for both the settings picker and current-chat controls. */
export function reasoningEffortValues(payload: ProviderModelsPayload | null, model: string, savedValues?: string[]): string[] {
  return [...new Set((catalogModel(payload, model)?.reasoning_efforts ?? savedValues ?? []).filter(Boolean))];
}
