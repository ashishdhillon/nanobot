import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import {
  AUTOMATION_BINDINGS_CHANGED,
  AUTOMATIONS_CHANGED,
  fetchSessionAutomations,
  SESSION_DELETED,
} from "@/lib/api";
import {
  createClientKeyedSwrCache,
  createKeyedSwrCache,
  type KeyedSwrCache,
} from "@/lib/client-swr-cache";
import type { SessionAutomationJob } from "@/lib/types";
import { useOptionalClient } from "@/providers/ClientProvider";

const AUTOMATIONS_REFRESH_MS = 3_000;
const AUTOMATIONS_OPEN_TTL_MS = 8_000;
const AUTOMATIONS_MAX_SESSIONS = 32;

const sessionAutomationJobsRegistry = createClientKeyedSwrCache<SessionAutomationJob[]>({
  ttlMs: AUTOMATIONS_OPEN_TTL_MS,
  maxEntries: AUTOMATIONS_MAX_SESSIONS,
  onSessionDeleted: (cache, sessionKey) => {
    cache.delete(sessionKey);
  },
  onAutomationsChanged: (cache, event) => {
    if (!event.excludeSessionKey) {
      cache.invalidate();
      return;
    }
    for (const key of cache.keys()) {
      if (key !== event.excludeSessionKey) {
        cache.invalidate(key);
      }
    }
  },
});

export function patchSessionAutomationJobs(
  client: object,
  sessionKey: string,
  jobId: string,
  updatedJobs: SessionAutomationJob[],
  removed = false,
): void {
  const cache = sessionAutomationJobsRegistry.peek(client);
  if (!cache) return;
  const current = cache.peek(sessionKey);
  if (!current) return;
  if (removed) {
    cache.set(sessionKey, current.filter((job) => job.id !== jobId));
    return;
  }
  const updated = updatedJobs.find((job) => job.id === jobId);
  if (!updated) return;
  const exists = current.some((job) => job.id === jobId);
  if (!exists) return;
  cache.set(
    sessionKey,
    current.map((job) => (job.id === jobId ? updated : job)),
  );
}

export function invalidateSessionAutomationJobs(client: object, sessionKey?: string): void {
  sessionAutomationJobsRegistry.peek(client)?.invalidate(sessionKey);
}

export function useSessionAutomationJobs(
  open: boolean,
  token: string,
  sessionKey: string,
  client?: object,
) {
  const pageVisible = usePageVisibility();
  const clientContext = useOptionalClient();
  const effectiveClient = client ?? clientContext?.client;
  const fallbackCacheRef = useRef<KeyedSwrCache<SessionAutomationJob[]> | null>(null);
  if (!fallbackCacheRef.current) {
    fallbackCacheRef.current = createKeyedSwrCache<SessionAutomationJob[]>({
      ttlMs: AUTOMATIONS_OPEN_TTL_MS,
      maxEntries: AUTOMATIONS_MAX_SESSIONS,
    });
  }
  const cache = effectiveClient
    ? sessionAutomationJobsRegistry.get(effectiveClient)
    : fallbackCacheRef.current;

  const subscribe = useCallback(
    (listener: () => void) => cache.subscribe(sessionKey, listener),
    [cache, sessionKey],
  );
  const getSnapshot = useCallback(
    () => cache.getSnapshot(sessionKey),
    [cache, sessionKey],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const [now, setNow] = useState(() => Date.now());
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const getToken = useCallback(
    () => tokenRef.current || clientContext?.getToken() || "",
    [clientContext],
  );

  const loadJobs = useCallback(async (options?: { force?: boolean }) => {
    try {
      await cache.load(
        sessionKey,
        async () => (await fetchSessionAutomations(getToken(), sessionKey)).jobs,
        options,
      );
    } catch {
      // Handled via snapshot.error / retained stale data in KeyedSwrCache.
    }
  }, [cache, getToken, sessionKey]);

  useEffect(() => {
    const invalidateOnChange = (event: Event) => {
      const excluded = (event as CustomEvent<{ excludeSessionKey?: string } | undefined>).detail?.excludeSessionKey;
      if (!excluded) {
        cache.invalidate();
        return;
      }
      if (excluded !== sessionKey) {
        cache.invalidate(sessionKey);
      }
    };
    const onSessionDeleted = (event: Event) => {
      const key = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (typeof key === "string" && key) {
        cache.delete(key);
      }
    };
    window.addEventListener(AUTOMATION_BINDINGS_CHANGED, invalidateOnChange);
    window.addEventListener(AUTOMATIONS_CHANGED, invalidateOnChange);
    window.addEventListener(SESSION_DELETED, onSessionDeleted);
    return () => {
      window.removeEventListener(AUTOMATION_BINDINGS_CHANGED, invalidateOnChange);
      window.removeEventListener(AUTOMATIONS_CHANGED, invalidateOnChange);
      window.removeEventListener(SESSION_DELETED, onSessionDeleted);
    };
  }, [cache, sessionKey]);

  useEffect(() => {
    if (!open || !pageVisible) return;
    void loadJobs();
    const refreshId = window.setInterval(() => {
      void loadJobs({ force: true });
    }, AUTOMATIONS_REFRESH_MS);
    const refreshOnFocus = () => {
      void loadJobs({ force: true });
    };
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      window.clearInterval(refreshId);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [open, pageVisible, loadJobs, snapshot.invalidation]);

  useEffect(() => {
    if (!open || !pageVisible) return;
    setNow(Date.now());
    const tickId = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tickId);
  }, [open, pageVisible]);

  return {
    jobs: snapshot.data ?? [],
    loading: open && !snapshot.hasData && (snapshot.pending || !snapshot.error),
    loadFailed: open && !snapshot.hasData && !snapshot.pending && Boolean(snapshot.error),
    now,
  };
}
