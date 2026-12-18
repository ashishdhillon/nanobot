/**
 * Client-scoped in-memory Stale-While-Revalidate (SWR) cache primitives.
 *
 * All caches are anchored to a `client` object via `WeakMap` and never persisted to
 * `localStorage` or `sessionStorage`. Retired clients (host switch, logout, auth expiry)
 * are automatically isolated and garbage-collected, while routine token rotation on the
 * same `client` preserves warm snapshots when fetchers read credentials lazily via `getToken()`.
 */

export const DEFAULT_SWR_TTL_MS = 30_000;
export const DEFAULT_KEYED_SWR_MAX_ENTRIES = 64;

export interface SwrSnapshot<T> {
  readonly data: T | undefined;
  readonly hasData: boolean;
  readonly updatedAt: number;
  readonly pending: boolean;
  readonly error: unknown;
  readonly invalidation: number;
}

export interface SwrResourceOptions {
  /** Default freshness TTL in milliseconds. Defaults to 30_000. */
  ttlMs?: number;
  /** Optional cooldown in milliseconds after failed non-forced reads. Defaults to 0. */
  retryCooldownMs?: number;
}

export interface SwrLoadOptions {
  /** Override freshness TTL for this read (ms). */
  ttlMs?: number;
  /** Bypass freshness TTL and failure cooldown. */
  force?: boolean;
  /** Start a fresh request even if one is already in flight, superseding the older read. */
  bypassInFlight?: boolean;
  /** Override failure cooldown for this read (ms). */
  retryCooldownMs?: number;
}

export interface SwrResource<T> {
  getSnapshot(): SwrSnapshot<T>;
  subscribe(listener: () => void): () => void;
  peek(): T | undefined;
  isFresh(ttlMs?: number): boolean;
  set(data: T): void;
  load(fetcher: (cached: T | undefined) => Promise<T>, options?: SwrLoadOptions): Promise<T>;
  /** Mark stale (SWR: retains last data to prevent skeleton flicker), supersede in-flight reads, and notify listeners. */
  invalidate(): void;
  /** Drop cached data completely, supersede in-flight reads, and notify listeners. */
  clear(): void;
}

export interface KeyedSwrCacheOptions extends SwrResourceOptions {
  /** Maximum retained entries for LRU eviction of idle keys. Defaults to 64. */
  maxEntries?: number;
}

export interface KeyedSwrCache<T> {
  getSnapshot(key: string): SwrSnapshot<T>;
  subscribe(key: string, listener: () => void): () => void;
  subscribeAll(listener: () => void): () => void;
  /** Read without promoting in LRU order (safe during render). */
  peek(key: string): T | undefined;
  /** Read and promote key in LRU order without triggering a fetch. */
  get(key: string): T | undefined;
  isFresh(key: string, ttlMs?: number): boolean;
  set(key: string, data: T): void;
  load(key: string, fetcher: (cached: T | undefined) => Promise<T>, options?: SwrLoadOptions): Promise<T>;
  /** Mark one key (or all keys if omitted) stale while retaining last data for SWR. */
  invalidate(key?: string): void;
  /** Remove one key completely and notify listeners. */
  delete(key: string): void;
  /** Remove all keys completely and notify listeners. */
  clear(): void;
  /** Snapshot of all currently cached keys. */
  keys(): string[];
}

export interface ClientAutomationsChangeEvent {
  bindingsChanged: boolean;
  excludeSessionKey?: string;
  deletedJobId?: string;
  changedChatJobId?: string;
}

export interface ClientScopedRegistryOptions<T> {
  onInvalidate?: (store: T) => void;
  onSessionDeleted?: (store: T, sessionKey: string) => void;
  onAutomationsChanged?: (store: T, event: ClientAutomationsChangeEvent) => void;
}

export interface ClientScopedRegistry<T> {
  get(client: object): T;
  peek(client: object): T | undefined;
  delete(client: object): void;
}

function isAbortError(error: unknown): boolean {
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  return Boolean(
    error
    && typeof error === "object"
    && "name" in error
    && (error as { name?: unknown }).name === "AbortError",
  );
}

function makeEmptySnapshot<T>(invalidation = 0): SwrSnapshot<T> {
  return {
    data: undefined,
    hasData: false,
    updatedAt: -Infinity,
    pending: false,
    error: null,
    invalidation,
  };
}

const clientInvalidators = new WeakMap<object, Set<() => void>>();
const clientSessionDeleteHandlers = new WeakMap<object, Set<(sessionKey: string) => void>>();
const clientAutomationsChangeHandlers = new WeakMap<object, Set<(event: ClientAutomationsChangeEvent) => void>>();

/**
 * Register a callback invoked when `invalidateClientCaches(client)` runs (e.g. on `client.onReady`).
 * Stored in a `WeakMap` keyed by `client`, so retired clients release all registrations automatically.
 */
export function registerClientCacheInvalidator(client: object, invalidator: () => void): () => void {
  let set = clientInvalidators.get(client);
  if (!set) {
    set = new Set();
    clientInvalidators.set(client, set);
  }
  set.add(invalidator);
  return () => {
    set?.delete(invalidator);
  };
}

/** Invalidate all SWR caches registered for `client` (retaining stale data so active UI does not flicker). */
export function invalidateClientCaches(client: object): void {
  const set = clientInvalidators.get(client);
  if (!set) return;
  for (const invalidator of [...set]) {
    invalidator();
  }
}

/** Register a callback invoked whenever `deleteSession(client, sessionKey)` deletes a session (even while views are unmounted). */
export function registerClientSessionDeleteHandler(
  client: object,
  handler: (sessionKey: string) => void,
): () => void {
  let set = clientSessionDeleteHandlers.get(client);
  if (!set) {
    set = new Set();
    clientSessionDeleteHandlers.set(client, set);
  }
  set.add(handler);
  return () => {
    set?.delete(handler);
  };
}

/** Notify all per-session caches registered for `client` that `sessionKey` was deleted. */
export function notifyClientSessionDeleted(client: object, sessionKey: string): void {
  const set = clientSessionDeleteHandlers.get(client);
  if (!set) return;
  for (const handler of [...set]) {
    handler(sessionKey);
  }
}

/** Register a callback invoked whenever automation mutations change jobs/bindings on `client` (even while views are unmounted). */
export function registerClientAutomationsChangeHandler(
  client: object,
  handler: (event: ClientAutomationsChangeEvent) => void,
): () => void {
  let set = clientAutomationsChangeHandlers.get(client);
  if (!set) {
    set = new Set();
    clientAutomationsChangeHandlers.set(client, set);
  }
  set.add(handler);
  return () => {
    set?.delete(handler);
  };
}

/** Notify all automation caches registered for `client` that automations changed. */
export function notifyClientAutomationsChanged(
  client: object,
  event: ClientAutomationsChangeEvent,
): void {
  const set = clientAutomationsChangeHandlers.get(client);
  if (!set) return;
  for (const handler of [...set]) {
    handler(event);
  }
}

export function createSwrResource<T>(options: SwrResourceOptions = {}): SwrResource<T> {
  const defaultTtlMs = options.ttlMs ?? DEFAULT_SWR_TTL_MS;
  const defaultCooldownMs = options.retryCooldownMs ?? 0;

  let snapshot: SwrSnapshot<T> = makeEmptySnapshot<T>(0);
  let revision = 0;
  let retryAfter = 0;
  let inFlight: Promise<T> | null = null;
  const listeners = new Set<() => void>();

  const publish = () => {
    for (const listener of [...listeners]) listener();
  };

  const isFresh = (ttlMs = defaultTtlMs): boolean =>
    snapshot.hasData
    && Number.isFinite(snapshot.updatedAt)
    && (ttlMs === Infinity || Date.now() - snapshot.updatedAt < ttlMs);

  const set = (data: T): void => {
    revision += 1;
    retryAfter = 0;
    inFlight = null;
    snapshot = {
      data,
      hasData: true,
      updatedAt: Date.now(),
      pending: false,
      error: null,
      invalidation: snapshot.invalidation,
    };
    publish();
  };

  const invalidate = (): void => {
    revision += 1;
    retryAfter = 0;
    inFlight = null;
    snapshot = {
      ...snapshot,
      updatedAt: -Infinity,
      pending: false,
      invalidation: snapshot.invalidation + 1,
    };
    publish();
  };

  const clear = (): void => {
    revision += 1;
    retryAfter = 0;
    inFlight = null;
    snapshot = makeEmptySnapshot<T>(snapshot.invalidation + 1);
    publish();
  };

  const load = (
    fetcher: (cached: T | undefined) => Promise<T>,
    loadOptions?: SwrLoadOptions,
  ): Promise<T> => {
    const force = loadOptions?.force === true;
    const bypassInFlight = loadOptions?.bypassInFlight === true;
    const ttlMs = loadOptions?.ttlMs ?? defaultTtlMs;
    const cooldownMs = loadOptions?.retryCooldownMs ?? defaultCooldownMs;

    if (!force && !bypassInFlight && isFresh(ttlMs)) {
      return Promise.resolve(snapshot.data as T);
    }
    if (inFlight && !bypassInFlight) {
      return inFlight;
    }
    if (!force && cooldownMs > 0 && Date.now() < retryAfter) {
      if (snapshot.hasData) return Promise.resolve(snapshot.data as T);
      return Promise.reject(snapshot.error ?? new Error("Request cooling down"));
    }

    if (bypassInFlight) {
      revision += 1;
      inFlight = null;
    }
    const reqRevision = revision;
    const cached = snapshot.hasData ? snapshot.data : undefined;

    snapshot = {
      ...snapshot,
      pending: true,
      ...(force ? { error: null } : {}),
    };
    publish();

    let rawPromise: Promise<T>;
    try {
      rawPromise = fetcher(cached);
    } catch (syncError) {
      rawPromise = Promise.reject(syncError);
    }

    const request: Promise<T> = rawPromise.then(
      (value) => {
        if (inFlight === request) inFlight = null;
        if (reqRevision !== revision) {
          return snapshot.hasData ? (snapshot.data as T) : value;
        }
        retryAfter = 0;
        snapshot = {
          data: value,
          hasData: true,
          updatedAt: Date.now(),
          pending: false,
          error: null,
          invalidation: snapshot.invalidation,
        };
        publish();
        return value;
      },
      (error) => {
        if (inFlight === request) inFlight = null;
        if (reqRevision !== revision) {
          if (snapshot.hasData) return snapshot.data as T;
          throw error;
        }
        if (isAbortError(error)) {
          snapshot = { ...snapshot, pending: false };
          publish();
          throw error;
        }
        if (cooldownMs > 0) {
          retryAfter = Date.now() + cooldownMs;
        }
        snapshot = {
          ...snapshot,
          pending: false,
          error,
        };
        publish();
        throw error;
      },
    );

    inFlight = request;
    return request;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    peek: () => (snapshot.hasData ? snapshot.data : undefined),
    isFresh,
    set,
    load,
    invalidate,
    clear,
  };
}

interface KeyedEntry<T> {
  snapshot: SwrSnapshot<T>;
  revision: number;
  retryAfter: number;
  inFlight: Promise<T> | null;
}

export function createKeyedSwrCache<T>(options: KeyedSwrCacheOptions = {}): KeyedSwrCache<T> {
  const defaultTtlMs = options.ttlMs ?? DEFAULT_SWR_TTL_MS;
  const defaultCooldownMs = options.retryCooldownMs ?? 0;
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_KEYED_SWR_MAX_ENTRIES);

  const entries = new Map<string, KeyedEntry<T>>();
  const keyListeners = new Map<string, Set<() => void>>();
  const globalListeners = new Set<() => void>();
  let storeInvalidation = 0;
  let emptySnapshot: SwrSnapshot<T> = makeEmptySnapshot<T>(0);

  const notifyKey = (key: string) => {
    const set = keyListeners.get(key);
    if (set) {
      for (const listener of [...set]) listener();
    }
    for (const listener of [...globalListeners]) listener();
  };

  const notifyAll = () => {
    const notified = new Set<() => void>();
    for (const set of [...keyListeners.values()]) {
      for (const listener of [...set]) {
        notified.add(listener);
        listener();
      }
    }
    for (const listener of [...globalListeners]) {
      if (!notified.has(listener)) listener();
    }
  };

  const touch = (key: string, entry: KeyedEntry<T>) => {
    entries.delete(key);
    entries.set(key, entry);
  };

  const evictOverflow = () => {
    if (entries.size <= maxEntries) return;
    for (const [candidate, entry] of entries) {
      if (entries.size <= maxEntries) break;
      if (entry.inFlight !== null) continue;
      if ((keyListeners.get(candidate)?.size ?? 0) > 0) continue;
      entries.delete(candidate);
    }
  };

  const getOrCreateEntry = (key: string): KeyedEntry<T> => {
    const existing = entries.get(key);
    if (existing) {
      touch(key, existing);
      return existing;
    }
    const created: KeyedEntry<T> = {
      snapshot: makeEmptySnapshot<T>(storeInvalidation),
      revision: 0,
      retryAfter: 0,
      inFlight: null,
    };
    entries.set(key, created);
    evictOverflow();
    return created;
  };

  const isFresh = (key: string, ttlMs = defaultTtlMs): boolean => {
    const entry = entries.get(key);
    if (!entry || !entry.snapshot.hasData || !Number.isFinite(entry.snapshot.updatedAt)) return false;
    return ttlMs === Infinity || Date.now() - entry.snapshot.updatedAt < ttlMs;
  };

  const set = (key: string, data: T): void => {
    const entry = getOrCreateEntry(key);
    entry.revision += 1;
    entry.retryAfter = 0;
    entry.inFlight = null;
    entry.snapshot = {
      data,
      hasData: true,
      updatedAt: Date.now(),
      pending: false,
      error: null,
      invalidation: entry.snapshot.invalidation,
    };
    evictOverflow();
    notifyKey(key);
  };

  const load = (
    key: string,
    fetcher: (cached: T | undefined) => Promise<T>,
    loadOptions?: SwrLoadOptions,
  ): Promise<T> => {
    const force = loadOptions?.force === true;
    const bypassInFlight = loadOptions?.bypassInFlight === true;
    const ttlMs = loadOptions?.ttlMs ?? defaultTtlMs;
    const cooldownMs = loadOptions?.retryCooldownMs ?? defaultCooldownMs;

    const existing = entries.get(key);
    if (existing && !force && !bypassInFlight && isFresh(key, ttlMs)) {
      touch(key, existing);
      return Promise.resolve(existing.snapshot.data as T);
    }
    if (existing?.inFlight && !bypassInFlight) {
      touch(key, existing);
      return existing.inFlight;
    }
    if (existing && !force && cooldownMs > 0 && Date.now() < existing.retryAfter) {
      if (existing.snapshot.hasData) return Promise.resolve(existing.snapshot.data as T);
      return Promise.reject(existing.snapshot.error ?? new Error("Request cooling down"));
    }

    const entry = getOrCreateEntry(key);
    if (bypassInFlight) {
      entry.revision += 1;
      entry.inFlight = null;
    }
    const reqRevision = entry.revision;
    const cached = entry.snapshot.hasData ? entry.snapshot.data : undefined;

    entry.snapshot = {
      ...entry.snapshot,
      pending: true,
      ...(force ? { error: null } : {}),
    };
    notifyKey(key);

    let rawPromise: Promise<T>;
    try {
      rawPromise = fetcher(cached);
    } catch (syncError) {
      rawPromise = Promise.reject(syncError);
    }

    const request: Promise<T> = rawPromise.then(
      (value) => {
        if (entry.inFlight === request) entry.inFlight = null;
        if (entries.get(key) !== entry || entry.revision !== reqRevision) {
          const current = entries.get(key);
          return current?.snapshot.hasData ? (current.snapshot.data as T) : value;
        }
        entry.retryAfter = 0;
        entry.snapshot = {
          data: value,
          hasData: true,
          updatedAt: Date.now(),
          pending: false,
          error: null,
          invalidation: entry.snapshot.invalidation,
        };
        touch(key, entry);
        evictOverflow();
        notifyKey(key);
        return value;
      },
      (error) => {
        if (entry.inFlight === request) entry.inFlight = null;
        if (entries.get(key) !== entry || entry.revision !== reqRevision) {
          const current = entries.get(key);
          if (current?.snapshot.hasData) return current.snapshot.data as T;
          throw error;
        }
        if (isAbortError(error)) {
          entry.snapshot = { ...entry.snapshot, pending: false };
          evictOverflow();
          notifyKey(key);
          throw error;
        }
        if (cooldownMs > 0) {
          entry.retryAfter = Date.now() + cooldownMs;
        }
        entry.snapshot = {
          ...entry.snapshot,
          pending: false,
          error,
        };
        evictOverflow();
        notifyKey(key);
        throw error;
      },
    );

    entry.inFlight = request;
    return request;
  };

  const invalidate = (key?: string): void => {
    if (key !== undefined) {
      const entry = entries.get(key);
      if (entry) {
        entry.revision += 1;
        entry.retryAfter = 0;
        entry.inFlight = null;
        entry.snapshot = {
          ...entry.snapshot,
          updatedAt: -Infinity,
          pending: false,
          invalidation: entry.snapshot.invalidation + 1,
        };
        notifyKey(key);
      }
      return;
    }

    storeInvalidation += 1;
    emptySnapshot = makeEmptySnapshot<T>(storeInvalidation);
    for (const entry of entries.values()) {
      entry.revision += 1;
      entry.retryAfter = 0;
      entry.inFlight = null;
      entry.snapshot = {
        ...entry.snapshot,
        updatedAt: -Infinity,
        pending: false,
        invalidation: entry.snapshot.invalidation + 1,
      };
    }
    notifyAll();
  };

  const remove = (key: string): void => {
    const entry = entries.get(key);
    if (!entry) return;
    entry.revision += 1;
    entry.inFlight = null;
    entries.delete(key);
    notifyKey(key);
  };

  const clear = (): void => {
    storeInvalidation += 1;
    emptySnapshot = makeEmptySnapshot<T>(storeInvalidation);
    for (const entry of entries.values()) {
      entry.revision += 1;
      entry.inFlight = null;
    }
    entries.clear();
    notifyAll();
  };

  return {
    getSnapshot: (key: string) => entries.get(key)?.snapshot ?? emptySnapshot,
    subscribe(key: string, listener: () => void) {
      let set = keyListeners.get(key);
      if (!set) {
        set = new Set();
        keyListeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) keyListeners.delete(key);
      };
    },
    subscribeAll(listener: () => void) {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },
    peek: (key: string) => {
      const entry = entries.get(key);
      return entry?.snapshot.hasData ? entry.snapshot.data : undefined;
    },
    get: (key: string) => {
      const entry = entries.get(key);
      if (!entry || !entry.snapshot.hasData) return undefined;
      touch(key, entry);
      return entry.snapshot.data;
    },
    isFresh,
    set,
    load,
    invalidate,
    delete: remove,
    clear,
    keys: () => [...entries.keys()],
  };
}

export function createClientScopedRegistry<T>(
  factory: (client: object) => T,
  options?: ClientScopedRegistryOptions<T>,
): ClientScopedRegistry<T> {
  const stores = new WeakMap<object, { store: T; unregisters: Array<() => void> }>();

  return {
    get(client: object): T {
      const existing = stores.get(client);
      if (existing) return existing.store;
      const store = factory(client);
      const unregisters: Array<() => void> = [];
      if (options?.onInvalidate) {
        unregisters.push(registerClientCacheInvalidator(client, () => options.onInvalidate!(store)));
      }
      if (options?.onSessionDeleted) {
        unregisters.push(registerClientSessionDeleteHandler(client, (sessionKey) => options.onSessionDeleted!(store, sessionKey)));
      }
      if (options?.onAutomationsChanged) {
        unregisters.push(registerClientAutomationsChangeHandler(client, (event) => options.onAutomationsChanged!(store, event)));
      }
      stores.set(client, { store, unregisters });
      return store;
    },
    peek(client: object): T | undefined {
      return stores.get(client)?.store;
    },
    delete(client: object): void {
      const existing = stores.get(client);
      if (!existing) return;
      for (const unregister of existing.unregisters) unregister();
      stores.delete(client);
    },
  };
}

export function createClientSwrResource<T>(
  options?: SwrResourceOptions & Omit<ClientScopedRegistryOptions<SwrResource<T>>, "onInvalidate">,
): ClientScopedRegistry<SwrResource<T>> {
  return createClientScopedRegistry(() => createSwrResource<T>(options), {
    onInvalidate: (store) => store.invalidate(),
    onSessionDeleted: options?.onSessionDeleted,
    onAutomationsChanged: options?.onAutomationsChanged,
  });
}

export function createClientKeyedSwrCache<T>(
  options?: KeyedSwrCacheOptions & Omit<ClientScopedRegistryOptions<KeyedSwrCache<T>>, "onInvalidate">,
): ClientScopedRegistry<KeyedSwrCache<T>> {
  return createClientScopedRegistry(() => createKeyedSwrCache<T>(options), {
    onInvalidate: (store) => store.invalidate(),
    onSessionDeleted: options?.onSessionDeleted,
    onAutomationsChanged: options?.onAutomationsChanged,
  });
}
