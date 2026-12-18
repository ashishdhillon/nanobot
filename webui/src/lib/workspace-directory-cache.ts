import {
  createClientScopedRegistry,
  createClientSwrResource,
  type SwrResource,
} from "@/lib/client-swr-cache";
import type {
  ProjectDirectory,
  WorkspaceDirectoriesPayload,
  WorkspacesPayload,
} from "@/lib/types";
import { normalizeWorkspacePath, type BrowseWorkspaceDirectories } from "@/lib/workspace";

const MAX_DIRECTORIES = 64;
const DIRECTORY_TTL_MS = 30_000;
const WORKSPACE_CATALOG_TTL_MS = 30_000;

export interface WorkspaceDirectoryCache {
  peek(path: string, query: string, hidden: boolean, partial?: boolean): WorkspaceDirectoriesPayload | undefined;
  load(path: string, query: string, hidden: boolean, partial?: boolean): Promise<WorkspaceDirectoriesPayload>;
  clear(): void;
}

export function createWorkspaceDirectoryCache(browse: BrowseWorkspaceDirectories): WorkspaceDirectoryCache {
  let browseImpl = browse;
  const entries = new Map<string, { result: WorkspaceDirectoriesPayload; expires: number }>();
  const pending = new Map<string, Promise<WorkspaceDirectoriesPayload>>();
  let generation = 0;
  const keyFor = (path: string, query: string, hidden: boolean, partial = false) =>
    JSON.stringify([normalizeWorkspacePath(path.trim()), query, hidden, partial]);

  function peek(path: string, query: string, hidden: boolean, partial = false) {
    const key = keyFor(path, query, hidden, partial);
    const entry = entries.get(key);
    if (!entry) return undefined;
    entries.delete(key);
    if (entry.expires <= Date.now()) return undefined;
    entries.set(key, entry);
    return entry.result;
  }

  function load(path: string, query: string, hidden: boolean, partial = false) {
    const cached = peek(path, query, hidden, partial);
    if (cached) return Promise.resolve(cached);
    const key = keyFor(path, query, hidden, partial);
    const existing = pending.get(key);
    if (existing) return existing;
    const reqGen = generation;
    const request = browseImpl(path, query, hidden, partial).then(result => {
      if (reqGen === generation) {
        entries.delete(key);
        entries.set(key, { result, expires: Date.now() + DIRECTORY_TTL_MS });
        if (entries.size > MAX_DIRECTORIES) entries.delete(entries.keys().next().value!);
      }
      return result;
    }).finally(() => {
      if (pending.get(key) === request) pending.delete(key);
    });
    pending.set(key, request);
    return request;
  }

  function clear() {
    generation += 1;
    entries.clear();
    pending.clear();
  }

  function setBrowse(nextBrowse: BrowseWorkspaceDirectories) {
    browseImpl = nextBrowse;
  }

  return Object.assign({ peek, load, clear }, { _setBrowse: setBrowse });
}

interface ClientDirectoryCacheEntry {
  cache: WorkspaceDirectoryCache & { _setBrowse: (nextBrowse: BrowseWorkspaceDirectories) => void };
}

const workspaceDirectoryRegistry = createClientScopedRegistry<ClientDirectoryCacheEntry>(
  () => ({
    cache: createWorkspaceDirectoryCache(() => Promise.reject(new Error("Directory browser unavailable"))) as
      WorkspaceDirectoryCache & { _setBrowse: (nextBrowse: BrowseWorkspaceDirectories) => void },
  }),
  { onInvalidate: (entry) => entry.cache.clear() },
);

export function getClientWorkspaceDirectoryCache(
  client: object,
  browse: BrowseWorkspaceDirectories,
): WorkspaceDirectoryCache {
  const entry = workspaceDirectoryRegistry.get(client);
  entry.cache._setBrowse(browse);
  return entry.cache;
}

const workspaceCatalogRegistry = createClientSwrResource<WorkspacesPayload>({
  ttlMs: WORKSPACE_CATALOG_TTL_MS,
});

export function getClientWorkspaceCatalogResource(client: object): SwrResource<WorkspacesPayload> {
  return workspaceCatalogRegistry.get(client);
}

export function updateClientWorkspaceFavorites(client: object, favorites: ProjectDirectory[]): void {
  const resource = workspaceCatalogRegistry.peek(client);
  const current = resource?.peek();
  if (!resource || !current) return;
  resource.set({ ...current, favorite_projects: favorites });
}

export function invalidateClientWorkspaceCatalog(client: object): void {
  workspaceCatalogRegistry.peek(client)?.invalidate();
}
