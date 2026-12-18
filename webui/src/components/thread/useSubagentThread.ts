import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSubagentThread, fetchSubagentThreadTraceDetail } from "@/lib/api";
import {
  createClientScopedRegistry,
  createKeyedSwrCache,
  type KeyedSwrCache,
} from "@/lib/client-swr-cache";
import { isActiveSubagentTask } from "@/lib/subagent-tasks";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type {
  SubagentTaskSnapshot,
  ThreadProjectionEvent,
  UIMessage,
  WebuiThreadPersistedPayload,
} from "@/lib/types";
import { useOptionalClient } from "@/providers/ClientProvider";

const LIVE_POLL_INTERVAL_MS = 1_500;
const SUBAGENT_THREAD_MAX_ENTRIES = 24;
const SUBAGENT_THREAD_TTL_MS = Number.MAX_SAFE_INTEGER;
const EMPTY_EXPANDED_DETAILS: Record<string, ThreadProjectionEvent[]> = {};

export interface CachedSubagentThread {
  thread: WebuiThreadPersistedPayload;
  taskRevision: number;
  expandedDetails: Record<string, ThreadProjectionEvent[]>;
}

interface SubagentThreadStore {
  cache: KeyedSwrCache<CachedSubagentThread>;
  keysBySession: Map<string, Set<string>>;
  detailInFlight: Map<string, Promise<void>>;
}

function createSubagentThreadStore(): SubagentThreadStore {
  return {
    cache: createKeyedSwrCache<CachedSubagentThread>({
      ttlMs: SUBAGENT_THREAD_TTL_MS,
      maxEntries: SUBAGENT_THREAD_MAX_ENTRIES,
    }),
    keysBySession: new Map(),
    detailInFlight: new Map(),
  };
}

const subagentThreadRegistry = createClientScopedRegistry<SubagentThreadStore>(
  createSubagentThreadStore,
  {
    onInvalidate: (store) => store.cache.invalidate(),
    onSessionDeleted: (store, sessionKey) => {
      const keys = store.keysBySession.get(sessionKey);
      if (!keys) return;
      for (const key of keys) store.cache.delete(key);
      store.keysBySession.delete(sessionKey);
    },
  },
);

function subagentThreadCacheKey(sessionKey: string, taskId: string): string {
  return `${sessionKey}:${taskId}`;
}

function trackSessionKey(store: SubagentThreadStore, sessionKey: string, cacheKey: string): void {
  let set = store.keysBySession.get(sessionKey);
  if (!set) {
    set = new Set();
    store.keysBySession.set(sessionKey, set);
  }
  set.add(cacheKey);
}

export function invalidateSubagentThread(client: object, sessionKey: string, taskId: string): void {
  subagentThreadRegistry.peek(client)?.cache.invalidate(subagentThreadCacheKey(sessionKey, taskId));
}

export function invalidateSubagentThreadsForSession(client: object, sessionKey: string): void {
  const store = subagentThreadRegistry.peek(client);
  if (!store) return;
  const keys = store.keysBySession.get(sessionKey);
  if (!keys) return;
  for (const key of keys) {
    store.cache.invalidate(key);
  }
}

export function useSubagentThread({ token, sessionKey, task, historyEnabled, client }: {
  token: string;
  sessionKey: string;
  task: SubagentTaskSnapshot;
  historyEnabled: boolean;
  client?: object;
}) {
  const pageVisible = usePageVisibility();
  const clientContext = useOptionalClient();
  const effectiveClient = client ?? clientContext?.client;
  const fallbackStoreRef = useRef<SubagentThreadStore | null>(null);
  if (!fallbackStoreRef.current) {
    fallbackStoreRef.current = createSubagentThreadStore();
  }
  const store = effectiveClient
    ? subagentThreadRegistry.get(effectiveClient)
    : fallbackStoreRef.current;

  const taskId = task.task_id;
  const taskRevision = task.revision;
  const active = isActiveSubagentTask(task);
  const cacheKey = subagentThreadCacheKey(sessionKey, taskId);

  const tokenRef = useRef(token);
  tokenRef.current = token;
  const getToken = useCallback(
    () => tokenRef.current || clientContext?.getToken() || "",
    [clientContext],
  );
  const taskRevisionRef = useRef(taskRevision);
  taskRevisionRef.current = taskRevision;

  const subscribe = useCallback(
    (listener: () => void) => store.cache.subscribe(cacheKey, listener),
    [cacheKey, store],
  );
  const getSnapshot = useCallback(
    () => store.cache.getSnapshot(cacheKey),
    [cacheKey, store],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const loadThread = useCallback(async (options?: {
    force?: boolean;
    bypassInFlight?: boolean;
  }) => {
    if (!historyEnabled) return;
    trackSessionKey(store, sessionKey, cacheKey);
    const cached = store.cache.peek(cacheKey);
    const currentRevision = taskRevisionRef.current;
    if (
      !options?.force
      && !options?.bypassInFlight
      && cached
      && cached.taskRevision === currentRevision
      && store.cache.isFresh(cacheKey)
    ) {
      return;
    }
    try {
      await store.cache.load(
        cacheKey,
        async (existing) => {
          const payload = await fetchSubagentThread(getToken(), sessionKey, taskId, {
            revision: existing?.thread.revision,
            cached: existing?.thread,
          });
          const latest = store.cache.peek(cacheKey) ?? existing;
          return {
            thread: payload,
            taskRevision: taskRevisionRef.current,
            expandedDetails: latest?.expandedDetails ?? EMPTY_EXPANDED_DETAILS,
          };
        },
        { force: true, bypassInFlight: options?.bypassInFlight },
      );
    } catch {
      // Handled via snapshot.error / retained stale thread in KeyedSwrCache.
    }
  }, [cacheKey, getToken, historyEnabled, sessionKey, store, taskId]);

  useEffect(() => {
    if (!historyEnabled || !pageVisible) return;
    void loadThread({ force: active });
  }, [active, historyEnabled, loadThread, pageVisible, snapshot.invalidation, taskRevision]);

  useEffect(() => {
    if (!historyEnabled || !pageVisible || !active) return;
    const timer = window.setInterval(() => {
      void loadThread({ force: true });
    }, LIVE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [active, historyEnabled, loadThread, pageVisible]);

  const loadTraceDetails = useCallback(async (refs: string[]) => {
    if (!historyEnabled || !refs.length) return;
    await Promise.all(refs.map((ref) => {
      const current = store.cache.peek(cacheKey);
      if (current?.expandedDetails[ref]) return Promise.resolve();
      const requestKey = `${cacheKey}:${ref}`;
      const existing = store.detailInFlight.get(requestKey);
      if (existing) return existing;
      const request = fetchSubagentThreadTraceDetail(getToken(), sessionKey, taskId, ref)
        .then((detail) => {
          const latest = store.cache.peek(cacheKey);
          if (!latest) return;
          if (latest.expandedDetails[ref] === detail.events) return;
          store.cache.set(cacheKey, {
            ...latest,
            expandedDetails: { ...latest.expandedDetails, [ref]: detail.events },
          });
        })
        .finally(() => {
          if (store.detailInFlight.get(requestKey) === request) {
            store.detailInFlight.delete(requestKey);
          }
        });
      store.detailInFlight.set(requestKey, request);
      return request;
    }));
  }, [cacheKey, getToken, historyEnabled, sessionKey, store, taskId]);

  const thread = snapshot.data?.thread ?? null;
  const expandedDetails = snapshot.data?.expandedDetails ?? EMPTY_EXPANDED_DETAILS;
  const error = snapshot.error
    ? (snapshot.error instanceof Error ? snapshot.error.message : String(snapshot.error))
    : null;

  const messages = useMemo(() => {
    if (historyEnabled) {
      if (!thread) return [];
      const projected = projectThreadEvents(thread.events);
      const hasExpanded = Object.keys(expandedDetails).length > 0;
      const expanded = hasExpanded
        ? projected.flatMap((row) => {
            const ref = row.traceDetail?.ref;
            const detailEvents = ref ? expandedDetails[ref] : undefined;
            if (!detailEvents) return [row];
            return projectThreadEvents(detailEvents).map((replacement, idx) => ({
              ...replacement,
              id: `detail:${ref}:${idx}`,
              activitySegmentId: row.activitySegmentId,
            }));
          })
        : projected;
      return projectWebuiThreadMessages(expanded);
    }
    const summary: UIMessage[] = [{ id: `${taskId}-description`, role: "user", content: task.task_description, createdAt: task.created_at * 1000 }];
    if (task.result) summary.push({
      id: `${taskId}-result`,
      role: "assistant",
      content: task.result,
      createdAt: (task.completed_at ?? task.created_at) * 1000,
    });
    return summary;
  }, [expandedDetails, historyEnabled, taskId, task.task_description, task.created_at, task.completed_at, task.result, thread]);

  const retry = useCallback(() => {
    void loadThread({ force: true, bypassInFlight: true });
  }, [loadThread]);

  const loading = historyEnabled && thread === null && error === null;
  return { messages, loading, error, activeTurnId: thread?.active_turn_id, retry, thread, loadTraceDetails };
}
