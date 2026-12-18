import { useCallback, useEffect, useMemo, useRef } from "react";
import type { FilePreviewAvailabilityResolver } from "@/components/FilePreviewAvailabilityContext";
import {
  createFilePreviewResource,
  deleteClientSessionFilePreviews,
  getClientFilePreviewResource,
} from "@/lib/file-preview-resource";
import {
  ApiError,
  fetchFilePreview,
  fetchFilePreviewAvailability,
  fetchFileReferenceMetadata,
  SESSION_DELETED,
} from "@/lib/api";
import {
  createClientKeyedSwrCache,
  createClientScopedRegistry,
} from "@/lib/client-swr-cache";
import type { FilePreviewPayload, FileReferenceMetadata } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

const AVAILABILITY_TTL_MS = 30_000;
const AVAILABILITY_MAX_ENTRIES = 256;
const METADATA_TTL_MS = 30_000;
const METADATA_MAX_ENTRIES = 128;

type FilePreviewAvailabilityCacheEntry = {
  available?: boolean;
  promise: Promise<boolean>;
  updatedAt: number;
  messageCount: number;
};

const availabilityCacheRegistry = createClientScopedRegistry<
  Map<string, FilePreviewAvailabilityCacheEntry>
>(
  () => new Map(),
  {
    onInvalidate: (entries) => entries.clear(),
    onSessionDeleted: (entries, deletedKey) => clearSessionAvailabilityEntries(entries, deletedKey),
  },
);

const fileMetadataCacheRegistry = createClientKeyedSwrCache<FileReferenceMetadata>({
  ttlMs: METADATA_TTL_MS,
  maxEntries: METADATA_MAX_ENTRIES,
  onSessionDeleted: (cache, deletedKey) => {
    const prefix = `${deletedKey}\0`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  },
});

function sessionScopedKey(sessionKey: string, path: string): string {
  return `${sessionKey}\0${path}`;
}

function clearSessionAvailabilityEntries(
  entries: Map<string, FilePreviewAvailabilityCacheEntry> | undefined,
  sessionKey: string,
): void {
  if (!entries) return;
  const prefix = `${sessionKey}\0`;
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
}

interface ThreadFileScope {
  previewSessionKey: string | null;
  chatId: string | null;
  temporary: boolean;
}

export function useThreadFileAvailability(
  { previewSessionKey, chatId, temporary }: ThreadFileScope,
  messageCount: number,
): FilePreviewAvailabilityResolver {
  const { client, getToken } = useClient();
  const availabilityCache = availabilityCacheRegistry.get(client);
  const messageCountRef = useRef(messageCount);
  messageCountRef.current = messageCount;

  useEffect(() => {
    const onSessionDeleted = (event: Event) => {
      const deletedKey = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (typeof deletedKey === "string" && deletedKey) {
        clearSessionAvailabilityEntries(availabilityCacheRegistry.peek(client), deletedKey);
      }
    };
    window.addEventListener(SESSION_DELETED, onSessionDeleted);
    const unsubUpdate = typeof client.onSessionUpdate === "function"
      ? client.onSessionUpdate((updatedChatId, scope) => {
          if (scope !== "history_invalidated" && scope !== "workspace_scope") return;
          clearSessionAvailabilityEntries(
            availabilityCacheRegistry.peek(client),
            `websocket:${updatedChatId}`,
          );
        })
      : undefined;
    return () => {
      window.removeEventListener(SESSION_DELETED, onSessionDeleted);
      unsubUpdate?.();
    };
  }, [client]);

  return useMemo<FilePreviewAvailabilityResolver>(() => {
    const peek = (path: string): boolean | undefined => {
      if (!previewSessionKey) return undefined;
      const entry = availabilityCache.get(sessionScopedKey(previewSessionKey, path));
      if (!entry || entry.available === undefined) return undefined;
      if (Date.now() - entry.updatedAt >= AVAILABILITY_TTL_MS) return undefined;
      if (entry.available === false && entry.messageCount !== messageCountRef.current) {
        return undefined;
      }
      return entry.available;
    };

    const resolve = (path: string): Promise<boolean> => {
      if (!previewSessionKey) return Promise.resolve(false);
      const cacheKey = sessionScopedKey(previewSessionKey, path);
      const currentCount = messageCountRef.current;
      const now = Date.now();
      const cached = availabilityCache.get(cacheKey);
      if (cached) {
        if (cached.available === undefined) {
          return cached.promise;
        }
        const fresh = now - cached.updatedAt < AVAILABILITY_TTL_MS;
        if (fresh && (cached.available === true || cached.messageCount === currentCount)) {
          availabilityCache.delete(cacheKey);
          availabilityCache.set(cacheKey, cached);
          return cached.promise;
        }
      }

      const request = temporary
        ? client.requestMutation<{ available: boolean }>("temporary_chat.file_preview", {
            chat_id: chatId, path, probe: true,
          }).then((result) => result.available)
        : fetchFilePreviewAvailability(getToken(), previewSessionKey, path);
      const pending = request.catch(
        (error: unknown) => {
          if (error instanceof ApiError) {
            if (error.status === 404 && /API route not found/i.test(error.message)) {
              return true;
            }
            if ([400, 403, 404, 413, 415].includes(error.status)) return false;
          }
          return false;
        },
      );
      const entry: FilePreviewAvailabilityCacheEntry = {
        promise: pending,
        updatedAt: now,
        messageCount: currentCount,
      };
      availabilityCache.delete(cacheKey);
      availabilityCache.set(cacheKey, entry);
      while (availabilityCache.size > AVAILABILITY_MAX_ENTRIES) {
        availabilityCache.delete(availabilityCache.keys().next().value!);
      }
      void pending.then((available) => {
        if (availabilityCache.get(cacheKey) === entry) {
          entry.available = available;
          entry.updatedAt = Date.now();
        }
      });
      return pending;
    };

    return Object.assign(resolve, { peek });
  }, [availabilityCache, chatId, client, getToken, previewSessionKey, temporary]);
}

function validateFileReferenceMetadata(value: FileReferenceMetadata): FileReferenceMetadata {
  if (
    typeof value.path !== "string"
    || !(value.relative_path === null || typeof value.relative_path === "string")
  ) {
    throw new Error("File metadata is unavailable on this gateway");
  }
  return value;
}

export function useThreadFiles({ previewSessionKey, chatId, temporary }: ThreadFileScope) {
  const { client, getToken } = useClient();
  const metadataCache = fileMetadataCacheRegistry.get(client);

  useEffect(() => {
    const onSessionDeleted = (event: Event) => {
      const deletedKey = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (typeof deletedKey === "string" && deletedKey) {
        deleteClientSessionFilePreviews(client, deletedKey);
        fileMetadataCacheRegistry.peek(client)?.clear();
      }
    };
    window.addEventListener(SESSION_DELETED, onSessionDeleted);
    const unsubUpdate = typeof client.onSessionUpdate === "function"
      ? client.onSessionUpdate((updatedChatId, scope) => {
          if (scope !== "history_invalidated" && scope !== "workspace_scope") return;
          deleteClientSessionFilePreviews(client, `websocket:${updatedChatId}`);
          fileMetadataCacheRegistry.peek(client)?.clear();
        })
      : undefined;
    return () => {
      window.removeEventListener(SESSION_DELETED, onSessionDeleted);
      unsubUpdate?.();
    };
  }, [client]);

  const loadTemporaryFilePreview = useCallback((path: string) =>
    client.requestMutation<FilePreviewPayload>("temporary_chat.file_preview", {
      chat_id: chatId, path,
    }).catch((error: unknown) => {
      if (error instanceof Error && "status" in error && typeof error.status === "number") {
        throw new ApiError(error.status, error.message);
      }
      throw error;
    }), [client, chatId]);

  const resolveFileMetadata = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    const cacheKey = sessionScopedKey(previewSessionKey, path);
    return metadataCache.load(cacheKey, async () => {
      const raw = temporary
        ? await client.requestMutation<FileReferenceMetadata>("temporary_chat.file_preview", {
            chat_id: chatId, path, metadata: true,
          })
        : await fetchFileReferenceMetadata(getToken(), previewSessionKey, path);
      return validateFileReferenceMetadata(raw);
    });
  }, [chatId, client, getToken, metadataCache, previewSessionKey, temporary]);

  const peekFileMetadata = useCallback((path: string) => {
    if (!previewSessionKey) return undefined;
    return metadataCache.peek(sessionScopedKey(previewSessionKey, path));
  }, [metadataCache, previewSessionKey]);

  const loadFilePreview = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    return temporary ? loadTemporaryFilePreview(path) : fetchFilePreview(getToken(), previewSessionKey, path);
  }, [previewSessionKey, temporary, loadTemporaryFilePreview, getToken]);

  const filePreviews = useMemo(
    () => (previewSessionKey
      ? getClientFilePreviewResource(client, previewSessionKey, loadFilePreview)
      : createFilePreviewResource(loadFilePreview)),
    [client, previewSessionKey, loadFilePreview],
  );

  const fileActions = useMemo(() => ({
    resolveMetadata: resolveFileMetadata,
    peekMetadata: peekFileMetadata,
    loadPreview: filePreviews.load,
    peekPreview: filePreviews.peek,
  }), [resolveFileMetadata, peekFileMetadata, filePreviews]);

  return { fileActions, filePreviews };
}
