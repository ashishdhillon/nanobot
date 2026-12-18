import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import {
  getClientProviderModelCatalog,
  getProviderModelCatalog,
  getProviderModelCatalogGeneration,
  isCatalogAvailable,
  providerModelCatalogSignature,
  subscribeProviderModelCatalogInvalidation,
} from "@/lib/provider-model-catalog";
import type { SettingsPayload } from "@/lib/types";
import { useOptionalClient } from "@/providers/ClientProvider";

const noopSubscribe = () => () => {};
const zeroGeneration = () => 0;

export function useProviderModelCatalog({ revision, token, provider, providerRow, enabled }: {
  revision: object;
  token: string;
  provider: string;
  providerRow?: SettingsPayload["providers"][number] | null;
  enabled: boolean;
}) {
  const clientCtx = useOptionalClient();
  const client = clientCtx?.client ?? null;
  const getToken = clientCtx?.getToken;
  const useClientCache = Boolean(client && providerRow !== undefined && providerRow !== null);
  const signature = useMemo(
    () => (useClientCache ? providerModelCatalogSignature(providerRow ?? undefined) : ""),
    [providerRow, useClientCache],
  );
  const subscribeInvalidation = useCallback(
    (listener: () => void) => (
      client && useClientCache
        ? subscribeProviderModelCatalogInvalidation(client, listener)
        : noopSubscribe()
    ),
    [client, useClientCache],
  );
  const getGeneration = useCallback(
    () => (client && useClientCache ? getProviderModelCatalogGeneration(client, provider) : zeroGeneration()),
    [client, provider, useClientCache],
  );
  const invalidationGeneration = useSyncExternalStore(
    subscribeInvalidation,
    getGeneration,
    getGeneration,
  );

  const catalog = useMemo(() => {
    if (client && useClientCache) {
      return getClientProviderModelCatalog(client, getToken ?? token, provider, signature);
    }
    return getProviderModelCatalog(revision, token, provider);
  }, [client, getToken, invalidationGeneration, provider, revision, signature, token, useClientCache]);

  const snapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot);

  useEffect(() => {
    if (enabled) void catalog.load();
  }, [catalog, enabled, invalidationGeneration]);

  const needsSignIn = snapshot.payload?.error_kind === "auth_required";
  const available = isCatalogAvailable(snapshot.payload);
  return {
    payload: snapshot.payload,
    needsSignIn,
    failed: snapshot.failed,
    refreshing: snapshot.pending,
    loading: enabled && !available && !needsSignIn
      && (snapshot.pending || (!snapshot.payload && !snapshot.failed)),
    retry: () => catalog.load(true),
  };
}
