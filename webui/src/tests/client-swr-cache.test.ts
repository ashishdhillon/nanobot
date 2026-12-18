import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createClientKeyedSwrCache,
  createClientScopedRegistry,
  createClientSwrResource,
  createKeyedSwrCache,
  createSwrResource,
  invalidateClientCaches,
  notifyClientAutomationsChanged,
  notifyClientSessionDeleted,
  registerClientAutomationsChangeHandler,
  registerClientCacheInvalidator,
  registerClientSessionDeleteHandler,
} from "@/lib/client-swr-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("client-swr-cache", () => {
  it("deduplicates in-flight loads, enforces TTL, and passes cached value for conditional ETag reads", async () => {
    const resource = createSwrResource<{ value: number; etag: string }>({ ttlMs: 5_000 });
    const first = deferred<{ value: number; etag: string }>();
    const fetcher = vi.fn(() => first.promise);

    const p1 = resource.load(fetcher);
    const p2 = resource.load(fetcher);
    expect(p1).toBe(p2);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(undefined);
    expect(resource.getSnapshot().pending).toBe(true);

    first.resolve({ value: 1, etag: "v1" });
    await expect(p1).resolves.toEqual({ value: 1, etag: "v1" });
    expect(resource.isFresh()).toBe(true);
    expect(resource.peek()).toEqual({ value: 1, etag: "v1" });

    // Within TTL, load returns cached value without invoking fetcher.
    await expect(resource.load(fetcher)).resolves.toEqual({ value: 1, etag: "v1" });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // After TTL expires, stale value is passed into fetcher for If-None-Match / 304 reuse.
    const now = Date.now() + 5_001;
    vi.spyOn(Date, "now").mockReturnValue(now);
    expect(resource.isFresh()).toBe(false);
    const second = vi.fn(async (cached: { value: number; etag: string } | undefined) => cached!);
    await expect(resource.load(second)).resolves.toEqual({ value: 1, etag: "v1" });
    expect(second).toHaveBeenCalledWith({ value: 1, etag: "v1" });
    expect(resource.isFresh()).toBe(true);
  });

  it("prevents stale in-flight reads from overwriting newer mutations or invalidations", async () => {
    const resource = createSwrResource<string>({ ttlMs: 10_000 });
    const oldRead = deferred<string>();
    const loading = resource.load(() => oldRead.promise);

    resource.set("mutated");
    oldRead.resolve("stale-read");
    await expect(loading).resolves.toBe("mutated");
    expect(resource.peek()).toBe("mutated");

    // A rejected old read after a mutation must not surface an error or clear data.
    const failingRead = deferred<string>();
    resource.invalidate();
    const loading2 = resource.load(() => failingRead.promise);
    resource.set("fresh-mutation");
    failingRead.reject(new Error("old failure"));
    await expect(loading2).resolves.toBe("fresh-mutation");
    expect(resource.getSnapshot().error).toBeNull();
    expect(resource.peek()).toBe("fresh-mutation");
  });

  it("retains stale data on invalidate and error, and keeps AbortError non-fatal", async () => {
    const resource = createSwrResource<string>({ ttlMs: 10_000 });
    resource.set("initial");
    resource.invalidate();
    expect(resource.peek()).toBe("initial");
    expect(resource.isFresh()).toBe(false);
    expect(resource.getSnapshot().invalidation).toBe(1);

    const infiniteSingle = createSwrResource<string>({ ttlMs: Infinity });
    infiniteSingle.set("immutable");
    expect(infiniteSingle.isFresh()).toBe(true);
    infiniteSingle.invalidate();
    expect(infiniteSingle.isFresh()).toBe(false);

    const infiniteKeyed = createKeyedSwrCache<string>({ ttlMs: Infinity });
    infiniteKeyed.set("k", "immutable");
    expect(infiniteKeyed.isFresh("k")).toBe(true);
    infiniteKeyed.invalidate("k");
    expect(infiniteKeyed.isFresh("k")).toBe(false);

    await expect(resource.load(() => Promise.reject(new DOMException("Aborted", "AbortError")))).rejects.toThrow("Aborted");
    expect(resource.getSnapshot().error).toBeNull();
    expect(resource.getSnapshot().pending).toBe(false);
    expect(resource.peek()).toBe("initial");

    await expect(resource.load(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    expect(resource.peek()).toBe("initial");
    expect(resource.getSnapshot().error).toBeInstanceOf(Error);
  });

  it("evicts idle LRU entries in keyed caches while preserving subscribed and in-flight entries", async () => {
    const cache = createKeyedSwrCache<string>({ maxEntries: 2, ttlMs: 10_000 });
    const unsubA = cache.subscribe("a", () => {});
    cache.set("a", "A");
    cache.set("b", "B");
    cache.set("c", "C");

    // "a" is subscribed so "b" (oldest idle) is evicted instead of "a".
    expect(cache.peek("a")).toBe("A");
    expect(cache.peek("b")).toBeUndefined();
    expect(cache.peek("c")).toBe("C");

    // Deleting a key while a load is in flight ignores the late response.
    const pending = deferred<string>();
    const loadD = cache.load("d", () => pending.promise);
    cache.delete("d");
    pending.resolve("late-D");
    await loadD;
    expect(cache.peek("d")).toBeUndefined();

    unsubA();
  });

  it("isolates client registries and notifies all registered invalidators via invalidateClientCaches", () => {
    const clientA = {};
    const clientB = {};
    const single = createClientSwrResource<number>({ ttlMs: 30_000 });
    const keyed = createClientKeyedSwrCache<string>({ ttlMs: 30_000 });
    const customInvalidated = vi.fn();
    const custom = createClientScopedRegistry(() => ({ count: 1 }), { onInvalidate: customInvalidated });
    const manualInvalidated = vi.fn();
    const unregisterManual = registerClientCacheInvalidator(clientA, manualInvalidated);

    single.get(clientA).set(42);
    single.get(clientB).set(99);
    keyed.get(clientA).set("k1", "v1");
    custom.get(clientA);

    const beforeEmptySnap = keyed.get(clientA).getSnapshot("missing");
    invalidateClientCaches(clientA);

    expect(single.get(clientA).isFresh()).toBe(false);
    expect(single.get(clientA).peek()).toBe(42);
    expect(single.get(clientB).isFresh()).toBe(true);
    expect(keyed.get(clientA).isFresh("k1")).toBe(false);
    expect(keyed.get(clientA).peek("k1")).toBe("v1");
    expect(keyed.get(clientA).getSnapshot("missing")).not.toBe(beforeEmptySnap);
    expect(keyed.get(clientA).getSnapshot("missing").invalidation).toBe(1);
    expect(customInvalidated).toHaveBeenCalledTimes(1);
    expect(manualInvalidated).toHaveBeenCalledTimes(1);

    unregisterManual();
    custom.delete(clientA);
    invalidateClientCaches(clientA);
    expect(customInvalidated).toHaveBeenCalledTimes(1);
    expect(manualInvalidated).toHaveBeenCalledTimes(1);
  });

  it("delivers client-scoped session deletion and automation change events even when views are unmounted", () => {
    const clientA = {};
    const clientB = {};
    const deletedKeys: string[] = [];
    const automationEvents: Array<{ bindingsChanged: boolean; excludeSessionKey?: string }> = [];

    const keyed = createClientKeyedSwrCache<string>({
      onSessionDeleted: (cache, key) => {
        deletedKeys.push(key);
        cache.delete(key);
      },
      onAutomationsChanged: (cache, event) => {
        automationEvents.push(event);
        for (const key of cache.keys()) {
          if (key !== event.excludeSessionKey) cache.invalidate(key);
        }
      },
    });
    const unregDelete = registerClientSessionDeleteHandler(clientA, (key) => deletedKeys.push(`manual:${key}`));
    const unregAuto = registerClientAutomationsChangeHandler(clientA, (event) => automationEvents.push(event));

    keyed.get(clientA).set("websocket:a", "A");
    keyed.get(clientA).set("websocket:b", "B");
    keyed.get(clientB).set("websocket:a", "other-client");

    notifyClientAutomationsChanged(clientA, { bindingsChanged: false, excludeSessionKey: "websocket:a" });
    expect(keyed.get(clientA).isFresh("websocket:a")).toBe(true);
    expect(keyed.get(clientA).isFresh("websocket:b")).toBe(false);
    expect(keyed.get(clientB).isFresh("websocket:a")).toBe(true);

    notifyClientSessionDeleted(clientA, "websocket:a");
    expect(keyed.get(clientA).peek("websocket:a")).toBeUndefined();
    expect(keyed.get(clientB).peek("websocket:a")).toBe("other-client");
    expect(deletedKeys).toEqual(["manual:websocket:a", "websocket:a"]);
    expect(automationEvents).toHaveLength(2);

    unregDelete();
    unregAuto();
    keyed.delete(clientA);
    notifyClientSessionDeleted(clientA, "websocket:b");
    expect(deletedKeys).toEqual(["manual:websocket:a", "websocket:a"]);
  });
});
