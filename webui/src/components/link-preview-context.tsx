import { createContext, useMemo, useRef, type ReactNode } from "react";

import { TooltipProvider } from "@/components/ui/tooltip-primitives";
import { fetchLinkPreview, type LinkPreviewData } from "@/lib/api";
import { createClientScopedRegistry } from "@/lib/client-swr-cache";
import { useOptionalClient } from "@/providers/ClientProvider";

const LINK_PREVIEW_TTL_MS = 60_000;
const LINK_PREVIEW_MAX_ENTRIES = 24;

interface LinkPreviewEntry {
  expires: number;
  promise: Promise<LinkPreviewData | null>;
  settled: boolean;
  value: LinkPreviewData | null;
}

const linkPreviewCacheRegistry = createClientScopedRegistry<Map<string, LinkPreviewEntry>>(
  () => new Map(),
  { onInvalidate: (cache) => cache.clear() },
);

export type LoadLinkPreview = ((url: string) => Promise<LinkPreviewData | null>) & {
  peek?: (url: string) => LinkPreviewData | null | undefined;
};

export const LinkPreviewContext = createContext<LoadLinkPreview | null>(null);

export function LinkPreviewProvider({ token, children }: { token?: string; children: ReactNode }) {
  const clientContext = useOptionalClient();
  const enabled = Boolean(token);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const fallbackCacheRef = useRef<Map<string, LinkPreviewEntry> | null>(null);
  if (!fallbackCacheRef.current) {
    fallbackCacheRef.current = new Map();
  }
  const cache = clientContext
    ? linkPreviewCacheRegistry.get(clientContext.client)
    : fallbackCacheRef.current;

  const load = useMemo((): LoadLinkPreview | null => {
    if (!enabled) return null;
    const peek = (url: string): LinkPreviewData | null | undefined => {
      const recent = cache.get(url);
      if (!recent || !recent.settled || recent.expires <= Date.now()) return undefined;
      return recent.value;
    };
    const fetchAndCache = (url: string): Promise<LinkPreviewData | null> => {
      const now = Date.now();
      const recent = cache.get(url);
      if (recent && recent.expires > now) {
        cache.delete(url);
        cache.set(url, recent);
        return recent.promise;
      }
      cache.delete(url);
      while (cache.size >= LINK_PREVIEW_MAX_ENTRIES) {
        cache.delete(cache.keys().next().value!);
      }
      const activeToken = tokenRef.current || clientContext?.getToken() || "";
      const promise = fetchLinkPreview(activeToken, url).catch(() => null);
      const entry: LinkPreviewEntry = {
        promise,
        expires: now + LINK_PREVIEW_TTL_MS,
        settled: false,
        value: null,
      };
      cache.set(url, entry);
      void promise.then((value) => {
        if (cache.get(url) === entry) {
          entry.settled = true;
          entry.value = value;
        }
      });
      return promise;
    };
    return Object.assign(fetchAndCache, { peek });
  }, [cache, clientContext, enabled]);

  return <LinkPreviewContext.Provider value={load}><TooltipProvider>{children}</TooltipProvider></LinkPreviewContext.Provider>;
}
