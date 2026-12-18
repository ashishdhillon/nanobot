import { useCallback, useEffect, type RefObject } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import {
  CLI_APPS_REFRESH_MAX_RETRIES,
  CLI_APPS_REFRESH_RETRY_MS,
} from "@/components/settings/system/AppsSettings";
import { catalogRequestErrorMessage } from "@/components/settings/system/catalog-request-error";
import { registerAppsCatalogRetry } from "@/components/settings/system/systemSettingsHelpers";
import type { SystemSettingsState } from "@/components/settings/system/useSystemSettingsState";
import {
  AUTOMATION_BINDINGS_CHANGED,
  AUTOMATIONS_CHANGED,
  fetchAutomations,
  fetchNanobotFeatures,
} from "@/lib/api";
import {
  AUTOMATIONS_TTL_MS,
  invalidateAutomationChatsCache,
  NANOBOT_FEATURES_CHANNELS_TTL_MS,
  NANOBOT_FEATURES_TTL_MS,
} from "@/lib/settings-system-cache";
import type { McpPresetInfo, RestartState, SettingsPayload } from "@/lib/types";

interface SystemSettingsEffectsOptions {
  latestSettings: RefObject<SettingsPayload>;
  applyRestartState: (payload: Partial<RestartState>) => void;
  state: SystemSettingsState;
  client: object;
  activeSection: SettingsSectionKey;
  getToken: () => string;
  pageVisible: boolean;
}

const MCP_RUNTIME_STATUS_REFRESH_MS = 1_000;
const mcpNeedsRefresh = (preset: McpPresetInfo) => preset.proxy_apply_status === "applying" || preset.runtime_status === "connecting";

export function useSystemSettingsEffects({
  state,
  client,
  activeSection,
  getToken,
  pageVisible,
  latestSettings,
  applyRestartState,
}: SystemSettingsEffectsOptions) {
  const { t } = useTranslation();
  const {
    automationRevision,
    automationsInvalidation,
    automationsResource,
    featuresInvalidation,
    featuresResource,
    mcpOAuthAbortRef,
    mcpOAuthFlowRef,
    mcpOAuthPollTimerRef,
    mountedRef,
    setAutomationsError,
    setAutomationsLoading,
    toolsCatalog,
    toolsCatalogInvalidation,
    setCliAppsError,
    setCliAppsLoading,
    setMcpError,
    setMcpPresetsLoading,
    setNanobotFeaturesError,
    setNanobotFeaturesLoading,
  } = state;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mcpOAuthFlowRef.current = null;
      if (mcpOAuthPollTimerRef.current !== null) {
        window.clearTimeout(mcpOAuthPollTimerRef.current);
        mcpOAuthPollTimerRef.current = null;
      }
      mcpOAuthAbortRef.current?.abort();
      mcpOAuthAbortRef.current = null;
    };
  }, [mcpOAuthAbortRef, mcpOAuthFlowRef, mcpOAuthPollTimerRef, mountedRef]);

  useEffect(() => {
    return registerAppsCatalogRetry(() => {
      setCliAppsError(null);
      setMcpError(null);
      toolsCatalog.invalidate();
    });
  }, [setCliAppsError, setMcpError, toolsCatalog]);

  useEffect(() => {
    setCliAppsError(null);
    setMcpError(null);
  }, [toolsCatalog]);

  useEffect(() => {
    const onAutomationBindingsChanged = () => {
      automationsResource.invalidate();
      invalidateAutomationChatsCache(client);
    };
    const onAutomationsChanged = () => {
      automationsResource.invalidate();
    };
    window.addEventListener(AUTOMATION_BINDINGS_CHANGED, onAutomationBindingsChanged);
    window.addEventListener(AUTOMATIONS_CHANGED, onAutomationsChanged);
    return () => {
      window.removeEventListener(AUTOMATION_BINDINGS_CHANGED, onAutomationBindingsChanged);
      window.removeEventListener(AUTOMATIONS_CHANGED, onAutomationsChanged);
    };
  }, [automationsResource, client]);

  const cliPending = Boolean(state.cliApps?.catalog_refresh_pending);
  const mcpConnecting = Boolean(state.mcpPresets?.presets.some(mcpNeedsRefresh));

  useEffect(() => {
    if (activeSection !== "apps") return;
    let cancelled = false;
    let retry: number | null = null;
    let retryCount = 0;
    const loadCliApps = (showLoading: boolean) => {
      if (showLoading) setCliAppsLoading(true);
      toolsCatalog.loadCliApps()
        .then(() => {
          if (cancelled) return;
          if (toolsCatalog.getSnapshot().cliApps?.catalog_refresh_pending && retryCount < CLI_APPS_REFRESH_MAX_RETRIES) {
            retryCount += 1;
            retry = window.setTimeout(() => {
              retry = null;
              loadCliApps(false);
            }, CLI_APPS_REFRESH_RETRY_MS);
          }
          setCliAppsError(null);
          setCliAppsLoading(false);
        })
        .catch((err) => {
          if (!cancelled) {
            setCliAppsError(catalogRequestErrorMessage(err, t));
            setCliAppsLoading(false);
          }
        });
    };
    const cached = toolsCatalog.getSnapshot().cliApps;
    setCliAppsLoading(!cached);
    if (!toolsCatalog.cliFresh()) loadCliApps(!cached);
    else if (cliPending) retry = window.setTimeout(() => loadCliApps(false), CLI_APPS_REFRESH_RETRY_MS);
    return () => {
      cancelled = true;
      if (retry !== null) window.clearTimeout(retry);
    };
  }, [activeSection, toolsCatalog, toolsCatalogInvalidation, cliPending, t]);

  useEffect(() => {
    if (
      !pageVisible
      || !["channels", "models", "browser", "image", "voice", "memory", "capabilities", "runtime"].includes(activeSection)
    ) {
      return;
    }
    let cancelled = false;
    let readError: string | null = null;
    const ttlMs = activeSection === "channels" ? NANOBOT_FEATURES_CHANNELS_TTL_MS : NANOBOT_FEATURES_TTL_MS;

    const refresh = async (showLoading = false, force = false): Promise<void> => {
      const previous = latestSettings.current;
      if (showLoading) setNanobotFeaturesLoading(true);
      try {
        const payload = await featuresResource.load(
          () => fetchNanobotFeatures(getToken()),
          { ttlMs, force },
        );
        if (!cancelled) {
          if (latestSettings.current === previous) applyRestartState(payload);
          if (readError) {
            const recovered = readError;
            setNanobotFeaturesError((error) => error === recovered ? null : error);
            readError = null;
          }
        }
      } catch (err) {
        const message = (err as Error).message;
        if (!cancelled && message !== "HTTP 404") {
          readError = message;
          setNanobotFeaturesError(message);
        }
      } finally {
        if (!cancelled && showLoading) setNanobotFeaturesLoading(false);
      }
    };

    const hasCached = featuresResource.getSnapshot().hasData;
    setNanobotFeaturesLoading(!hasCached);
    if (!featuresResource.isFresh(ttlMs)) {
      void refresh(!hasCached, false);
    }

    const interval = activeSection === "channels"
      ? window.setInterval(() => void refresh(false, true), NANOBOT_FEATURES_CHANNELS_TTL_MS)
      : null;
    const refreshOnFocus = () => {
      if (activeSection === "channels" && document.visibilityState !== "hidden") {
        void refresh(false, true);
      }
    };
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      cancelled = true;
      if (interval !== null) window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [
    activeSection,
    applyRestartState,
    featuresInvalidation,
    featuresResource,
    getToken,
    latestSettings,
    pageVisible,
    setNanobotFeaturesError,
    setNanobotFeaturesLoading,
  ]);

  useEffect(() => {
    if (activeSection !== "apps" || !pageVisible) return;
    let cancelled = false;
    let retry: number | null = null;
    let readFailed = false;
    const loadMcpPresets = (showLoading: boolean) => {
      if (showLoading) setMcpPresetsLoading(true);
      toolsCatalog.loadMcpPresets()
        .then(() => {
          if (cancelled) return;
          readFailed = false;
          if (toolsCatalog.getSnapshot().mcpPresets?.presets.some(mcpNeedsRefresh)) {
            retry = window.setTimeout(() => {
              retry = null;
              loadMcpPresets(false);
            }, MCP_RUNTIME_STATUS_REFRESH_MS);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          if (!readFailed) setMcpError(catalogRequestErrorMessage(err, t));
          readFailed = true;
          if (mcpConnecting) retry = window.setTimeout(() => loadMcpPresets(false), 5_000);
        })
        .finally(() => {
          if (!cancelled && showLoading) setMcpPresetsLoading(false);
        });
    };
    const cached = toolsCatalog.getSnapshot().mcpPresets;
    setMcpPresetsLoading(!cached);
    if (!toolsCatalog.mcpFresh()) loadMcpPresets(!cached);
    else if (mcpConnecting) retry = window.setTimeout(() => loadMcpPresets(false), MCP_RUNTIME_STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      if (retry !== null) window.clearTimeout(retry);
    };
  }, [activeSection, toolsCatalog, toolsCatalogInvalidation, pageVisible, mcpConnecting, t]);

  const refreshAutomations = useCallback(
    async (showLoading = false) => {
      const showSkeleton = showLoading && !automationsResource.getSnapshot().hasData;
      if (showSkeleton) setAutomationsLoading(true);
      try {
        const revision = automationRevision.current;
        await automationsResource.load(() => fetchAutomations(getToken()), { force: true });
        if (automationRevision.current !== revision) return;
        setAutomationsError(null);
      } catch (err) {
        setAutomationsError((err as Error).message);
      } finally {
        if (showSkeleton) setAutomationsLoading(false);
      }
    },
    [automationRevision, automationsResource, getToken, setAutomationsError, setAutomationsLoading],
  );

  useEffect(() => {
    if (activeSection !== "automations" || !pageVisible) return;
    let cancelled = false;
    const refresh = async (showLoading = false, force = false) => {
      if (cancelled) return;
      if (showLoading) setAutomationsLoading(true);
      try {
        const revision = automationRevision.current;
        await automationsResource.load(
          () => fetchAutomations(getToken()),
          { ttlMs: AUTOMATIONS_TTL_MS, force },
        );
        if (cancelled || automationRevision.current !== revision) return;
        setAutomationsError(null);
      } catch (err) {
        if (!cancelled) setAutomationsError((err as Error).message);
      } finally {
        if (!cancelled && showLoading) setAutomationsLoading(false);
      }
    };

    const hasCached = automationsResource.getSnapshot().hasData;
    setAutomationsLoading(!hasCached);
    if (!automationsResource.isFresh(AUTOMATIONS_TTL_MS)) {
      void refresh(!hasCached, false);
    }

    const interval = window.setInterval(() => void refresh(false, true), AUTOMATIONS_TTL_MS);
    const refreshOnFocus = () => void refresh(false, true);
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [
    activeSection,
    automationRevision,
    automationsInvalidation,
    automationsResource,
    getToken,
    pageVisible,
    setAutomationsError,
    setAutomationsLoading,
  ]);

  return { refreshAutomations };
}
