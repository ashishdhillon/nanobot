import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { todayInTimeZone } from "@/components/settings/usage-activity";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { fetchSettingsUsage } from "@/lib/api";
import { getUsageScopeCache, USAGE_FRESH_TTL_MS } from "@/lib/settings-usage-cache";
import type { SettingsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

type Usage = NonNullable<SettingsPayload["usage"]>;

export function useUsagePolling({
  initialUsage,
  timeZone,
  details,
}: {
  initialUsage?: Usage;
  timeZone?: string;
  details: boolean;
}) {
  const { client, getToken } = useClient();
  const pageVisible = usePageVisibility();
  const dayKey = todayInTimeZone(timeZone);
  const scopeCache = useMemo(
    () => getUsageScopeCache(client, timeZone, dayKey),
    [client, timeZone, dayKey],
  );
  const overviewSnap = useSyncExternalStore(scopeCache.overview.subscribe, scopeCache.overview.getSnapshot);
  const modelsSnap = useSyncExternalStore(scopeCache.models.subscribe, scopeCache.models.getSnapshot);

  const initialOverview = initialUsage;
  const initialModels = initialUsage?.model_days_30d ? initialUsage : undefined;
  const cachedOverview = overviewSnap.hasData ? overviewSnap.data : initialOverview;
  const cachedModels = modelsSnap.hasData ? modelsSnap.data : initialModels;
  const usage = details ? (cachedModels ?? cachedOverview) : (cachedOverview ?? cachedModels);
  const hasActiveSnapshot = details ? Boolean(cachedModels) : Boolean(cachedOverview ?? cachedModels);

  const [interactiveLoading, setInteractiveLoading] = useState(() => !hasActiveSnapshot);
  const [error, setError] = useState(false);
  const previousDetails = useRef(details);
  const retryRef = useRef<(() => void) | null>(null);
  const initialOverviewRef = useRef(initialOverview);
  initialOverviewRef.current = initialOverview;
  const initialModelsRef = useRef(initialModels);
  initialModelsRef.current = initialModels;

  useEffect(() => {
    setInteractiveLoading(!hasActiveSnapshot);
    if (hasActiveSnapshot) setError(false);
  }, [scopeCache, details, hasActiveSnapshot]);

  const activeInvalidation = details ? modelsSnap.invalidation : overviewSnap.invalidation;

  useEffect(() => {
    const closingDetails = previousDetails.current && !details;
    previousDetails.current = details;
    if (!pageVisible) {
      retryRef.current = null;
      return;
    }

    const controller = new AbortController();
    let unmounted = false;

    const refresh = async (interactive: boolean, force = false) => {
      const slot = details ? scopeCache.models : scopeCache.overview;
      const isSatisfiedByModels = !details && !force && scopeCache.models.isFresh(USAGE_FRESH_TTL_MS);
      if (isSatisfiedByModels) {
        if (!unmounted) {
          setInteractiveLoading(false);
          setError(false);
        }
        return;
      }

      const fallbackCached = details ? initialModelsRef.current : initialOverviewRef.current;
      const hasSnapshot = details
        ? Boolean(slot.peek() ?? fallbackCached)
        : Boolean(scopeCache.overview.peek() ?? scopeCache.models.peek() ?? fallbackCached);

      if (interactive && !hasSnapshot) {
        setError(false);
        setInteractiveLoading(true);
      }

      try {
        await slot.load(
          (cached) => fetchSettingsUsage(getToken(), {
            details,
            cached: cached ?? fallbackCached,
            signal: controller.signal,
          }),
          { force, ttlMs: USAGE_FRESH_TTL_MS },
        );
        if (!unmounted && !controller.signal.aborted) {
          setError(false);
        }
      } catch {
        // Keep the last telemetry snapshot during transient failures; surface an error whenever
        // the active view (`overview` or `models` details) has not loaded a snapshot yet.
        const nowHasSnapshot = details
          ? Boolean(slot.peek() ?? fallbackCached)
          : Boolean(scopeCache.overview.peek() ?? scopeCache.models.peek() ?? fallbackCached);
        if (!unmounted && !controller.signal.aborted && !nowHasSnapshot) {
          setError(true);
        }
      } finally {
        if (!unmounted && !controller.signal.aborted && interactive) {
          setInteractiveLoading(false);
        }
      }
    };

    retryRef.current = () => { void refresh(true, true); };
    const onFocus = () => { void refresh(false, false); };
    if (!closingDetails) void refresh(true, false);
    const interval = window.setInterval(() => void refresh(false, false), USAGE_FRESH_TTL_MS);
    window.addEventListener("focus", onFocus);
    return () => {
      unmounted = true;
      retryRef.current = null;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        controller.abort();
      }
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [activeInvalidation, details, getToken, pageVisible, scopeCache]);

  const retry = useCallback(() => {
    retryRef.current?.();
  }, []);

  const loading = !hasActiveSnapshot && interactiveLoading;
  return { usage, loading, error, retry };
}

export function TokenUsageOverview({
  initialUsage,
  timeZone,
  onOpenUsagePage,
}: {
  initialUsage?: Usage;
  timeZone?: string;
  onOpenUsagePage?: () => void;
}) {
  const { t } = useTranslation();
  const [details, setDetails] = useState(false);
  const [errorDismissed, setErrorDismissed] = useState(false);
  const { usage, loading, error, retry } = useUsagePolling({ initialUsage, timeZone, details });

  useEffect(() => {
    if (!error) setErrorDismissed(false);
  }, [error]);

  const showErrorToast = !details && error && !usage && !errorDismissed;
  const handleRetry = useCallback(() => {
    setErrorDismissed(false);
    retry();
  }, [retry]);

  return (
    <>
      <LocalToastViewport surface="catalog">
        {showErrorToast ? (
          <PersistentToast
            tone="error"
            message={t("settings.usage.unavailable", { defaultValue: "Usage data is unavailable." })}
            action={{ label: t("common.retry", { defaultValue: "Retry" }), run: handleRetry }}
            secondaryAction={{ label: t("common.dismiss", { defaultValue: "Dismiss" }), run: () => setErrorDismissed(true) }}
          />
        ) : null}
      </LocalToastViewport>
      <TokenUsageCard
        usage={usage}
        timeZone={timeZone}
        loading={loading && !usage}
        unavailablePlaceholder={showErrorToast}
        detailsLoading={details && loading}
        detailsError={details && error}
        onRetryDetails={handleRetry}
        onDetailsOpenChange={setDetails}
        onOpenUsagePage={onOpenUsagePage}
      />
    </>
  );
}
