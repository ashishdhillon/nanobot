import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import { AUTOMATION_BINDINGS_CHANGED, fetchSessionAutomationCounts } from "@/lib/api";
import {
  createClientScopedRegistry,
  createSwrResource,
  type SwrResource,
} from "@/lib/client-swr-cache";
import { useOptionalClient } from "@/providers/ClientProvider";

type Counts = ReadonlyMap<string, number> | null;

const AUTOMATION_COUNTS_TTL_MS = 20_000;

interface AutomationCountsStore {
  resource: SwrResource<ReadonlyMap<string, number>>;
  controller: AbortController | null;
}

function createAutomationCountsStore(): AutomationCountsStore {
  return {
    resource: createSwrResource<ReadonlyMap<string, number>>({ ttlMs: AUTOMATION_COUNTS_TTL_MS }),
    controller: null,
  };
}

const automationCountsRegistry = createClientScopedRegistry<AutomationCountsStore>(
  createAutomationCountsStore,
  {
    onInvalidate: (store) => store.resource.invalidate(),
    onAutomationsChanged: (store, event) => {
      if (!event.bindingsChanged) return;
      store.controller?.abort();
      store.controller = null;
      store.resource.clear();
    },
  },
);

export function useSessionAutomationCounts(getToken: () => string, enabled: boolean) {
  const pageVisible = usePageVisibility();
  const active = enabled && pageVisible;
  const clientContext = useOptionalClient();
  const fallbackStoreRef = useRef<AutomationCountsStore | null>(null);
  if (!fallbackStoreRef.current) {
    fallbackStoreRef.current = createAutomationCountsStore();
  }
  const store = clientContext
    ? automationCountsRegistry.get(clientContext.client)
    : fallbackStoreRef.current;

  const snapshot = useSyncExternalStore(
    store.resource.subscribe,
    store.resource.getSnapshot,
    store.resource.getSnapshot,
  );

  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const activeRef = useRef(active);
  activeRef.current = active;
  const handledInvalidationRef = useRef(snapshot.invalidation);
  const storeRef = useRef(store);
  if (storeRef.current !== store) {
    storeRef.current = store;
    handledInvalidationRef.current = snapshot.invalidation;
  }

  const loadCounts = useCallback(async (options?: {
    force?: boolean;
    bypassInFlight?: boolean;
  }): Promise<Counts> => {
    if (!activeRef.current) return null;
    if (options?.bypassInFlight) {
      store.controller?.abort();
      store.controller = null;
    }
    try {
      return await store.resource.load(async () => {
        const controller = new AbortController();
        store.controller = controller;
        try {
          const next = await fetchSessionAutomationCounts(getTokenRef.current(), controller.signal);
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          return next;
        } finally {
          if (store.controller === controller) store.controller = null;
        }
      }, options);
    } catch {
      return null;
    }
  }, [store]);

  const refresh = useCallback((): Promise<Counts> => {
    return loadCounts({ force: true, bypassInFlight: true });
  }, [loadCounts]);

  useEffect(() => {
    const onBindingsChanged = () => {
      store.controller?.abort();
      store.controller = null;
      store.resource.clear();
      handledInvalidationRef.current = store.resource.getSnapshot().invalidation;
      if (activeRef.current) {
        void loadCounts({ force: true, bypassInFlight: true });
      }
    };
    window.addEventListener(AUTOMATION_BINDINGS_CHANGED, onBindingsChanged);
    return () => {
      window.removeEventListener(AUTOMATION_BINDINGS_CHANGED, onBindingsChanged);
    };
  }, [loadCounts, store]);

  useEffect(() => {
    if (!active) return;
    handledInvalidationRef.current = store.resource.getSnapshot().invalidation;
    void loadCounts();
    const revalidate = () => {
      void loadCounts({ force: true });
    };
    window.addEventListener("focus", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
    };
  }, [active, loadCounts, store]);

  useEffect(() => {
    if (snapshot.invalidation === handledInvalidationRef.current) return;
    handledInvalidationRef.current = snapshot.invalidation;
    if (active) {
      void loadCounts();
    }
  }, [active, loadCounts, snapshot.invalidation]);

  return { counts: snapshot.data ?? null, refresh };
}
