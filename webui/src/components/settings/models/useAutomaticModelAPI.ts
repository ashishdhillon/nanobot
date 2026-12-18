import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { fetchAutomaticModelAPI } from "@/lib/api";
import {
  automaticModelApiCache,
  automaticModelApiProviderFingerprint,
} from "@/lib/automatic-model-api-cache";
import type { SwrSnapshot } from "@/lib/client-swr-cache";
import type { AutomaticModelAPIPayload, SettingsPayload } from "@/lib/types";
import { useOptionalClient } from "@/providers/ClientProvider";

const noopSubscribe = () => () => {};
const EMPTY_SNAPSHOT: SwrSnapshot<AutomaticModelAPIPayload> = Object.freeze({
  data: undefined,
  hasData: false,
  updatedAt: -Infinity,
  pending: false,
  error: null,
  invalidation: 0,
});
const emptySnapshot = () => EMPTY_SNAPSHOT;

export function useAutomaticModelAPI({
  token, provider, model, reasoningEffort, providers, editorOpen,
}: {
  token: string;
  provider: string;
  model: string;
  reasoningEffort: string;
  providers: SettingsPayload["providers"];
  editorOpen: boolean;
}): AutomaticModelAPIPayload | null {
  const clientCtx = useOptionalClient();
  const client = clientCtx?.client ?? null;
  const getToken = clientCtx?.getToken;
  const cache = useMemo(() => (client ? automaticModelApiCache.get(client) : null), [client]);
  const fingerprint = useMemo(
    () => automaticModelApiProviderFingerprint(providers, provider),
    [providers, provider],
  );
  const trimmedModel = model.trim();
  const scope = useMemo(
    () => JSON.stringify([client ? null : token, provider, trimmedModel, reasoningEffort, fingerprint]),
    [client, fingerprint, provider, reasoningEffort, token, trimmedModel],
  );

  const subscribe = useCallback(
    (listener: () => void) => (cache ? cache.subscribe(scope, listener) : noopSubscribe()),
    [cache, scope],
  );
  const getSnapshot = useCallback(
    () => (cache ? cache.getSnapshot(scope) : emptySnapshot()),
    [cache, scope],
  );
  const cachedSnap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const [fallbackPreview, setFallbackPreview] = useState<{
    scope: string;
    result: AutomaticModelAPIPayload;
  } | null>(null);

  useEffect(() => {
    if (!editorOpen || !trimmedModel) return;
    if (cache) {
      if (cache.isFresh(scope)) return;
      const timer = window.setTimeout(() => {
        const activeToken = getToken ? getToken() : token;
        void cache
          .load(scope, () => fetchAutomaticModelAPI(activeToken, provider, model, reasoningEffort))
          .catch(() => undefined);
      }, 150);
      return () => {
        window.clearTimeout(timer);
      };
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetchAutomaticModelAPI(token, provider, model, reasoningEffort)
        .then((result) => {
          if (!cancelled) setFallbackPreview({ scope, result });
        })
        .catch(() => {
          if (!cancelled) setFallbackPreview(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cache, cachedSnap.invalidation, editorOpen, getToken, model, provider, reasoningEffort, scope, token, trimmedModel]);

  if (cache) return cachedSnap.data ?? null;
  return fallbackPreview?.scope === scope ? fallbackPreview.result : null;
}
