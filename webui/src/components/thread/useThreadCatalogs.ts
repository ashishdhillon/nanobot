import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fetchInstalledCliApps, listSlashCommands } from "@/lib/api";
import { CLI_APPS_CHANGED_EVENT, installedCliAppsFromPayload, isCliAppsPayload } from "@/lib/cli-app-events";
import { createClientSwrResource } from "@/lib/client-swr-cache";
import { useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import { installedMcpPresetsFromPayload } from "@/lib/mcp-preset-events";
import { getToolsCatalog, type ToolsCatalog } from "@/lib/tools-catalog-cache";
import type { CliAppInfo, CliAppsPayload, SlashCommand } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

const INSTALLED_CLI_APPS_TTL_MS = 30_000;
const SLASH_COMMANDS_TTL_MS = Number.MAX_SAFE_INTEGER;

const installedCliAppsRegistry = createClientSwrResource<CliAppsPayload>({
  ttlMs: INSTALLED_CLI_APPS_TTL_MS,
});

const slashCommandsRegistry = createClientSwrResource<SlashCommand[]>({
  ttlMs: SLASH_COMMANDS_TTL_MS,
});

function useInstalledCliApps(
  client: object,
  toolsCatalog: ToolsCatalog,
  requestCount: number,
  getToken: () => string,
) {
  const resource = installedCliAppsRegistry.get(client);
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot,
  );
  const toolsSnapshot = useSyncExternalStore(
    toolsCatalog.subscribe,
    toolsCatalog.getSnapshot,
    toolsCatalog.getSnapshot,
  );

  const requestCountRef = useRef(requestCount);
  requestCountRef.current = requestCount;
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const lastToolsCliAppsRef = useRef<CliAppsPayload | null>(toolsSnapshot.cliApps);

  useEffect(() => {
    if (toolsSnapshot.cliApps && toolsSnapshot.cliApps !== lastToolsCliAppsRef.current) {
      lastToolsCliAppsRef.current = toolsSnapshot.cliApps;
      resource.set(toolsSnapshot.cliApps);
    }
  }, [resource, toolsSnapshot.cliApps]);

  const loadInstalled = useCallback((options?: { force?: boolean; bypassInFlight?: boolean }) => {
    if (!options?.force && (resource.isFresh() || toolsCatalog.cliFresh())) {
      return;
    }
    void resource.load(() => fetchInstalledCliApps(getTokenRef.current()), options).catch(() => {
      // Keep the last successful catalog during transient refresh failures.
    });
  }, [resource, toolsCatalog]);

  useEffect(() => {
    if (!requestCount) return;
    loadInstalled();
  }, [loadInstalled, requestCount, snapshot.invalidation]);

  useEffect(() => {
    let cancelled = false;
    let refreshQueued = false;
    const queueRefresh = () => {
      if (!requestCountRef.current || document.visibilityState === "hidden" || refreshQueued) return;
      refreshQueued = true;
      queueMicrotask(() => {
        refreshQueued = false;
        if (!cancelled) loadInstalled({ force: true, bypassInFlight: true });
      });
    };

    const refreshOnChanged = (event: Event) => {
      const payload = (event as CustomEvent<unknown>).detail;
      if (isCliAppsPayload(payload)) {
        resource.set(payload);
        return;
      }
      resource.invalidate();
      queueRefresh();
    };

    window.addEventListener(CLI_APPS_CHANGED_EVENT, refreshOnChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(CLI_APPS_CHANGED_EVENT, refreshOnChanged);
    };
  }, [loadInstalled, resource]);

  const activePayload = snapshot.data ?? toolsSnapshot.cliApps;
  return useMemo<CliAppInfo[]>(
    () => (activePayload ? installedCliAppsFromPayload(activePayload) : []),
    [activePayload],
  );
}

export function useThreadMentionCatalogs() {
  const { client, token, getToken } = useClient();
  const [mentionCatalogRequestCount, setMentionCatalogRequestCount] = useState(0);
  const requestMentionCatalogs = useCallback(() => setMentionCatalogRequestCount((count) => count + 1), []);
  const toolsCatalog = getToolsCatalog(client, getToken ?? token);
  const cliApps = useInstalledCliApps(client, toolsCatalog, mentionCatalogRequestCount, getToken);
  const mcpPayload = useMcpPresetCatalog(toolsCatalog, mentionCatalogRequestCount, true);
  const mcpPresets = useMemo(() => mcpPayload ? installedMcpPresetsFromPayload(mcpPayload) : [], [mcpPayload]);
  return { requestMentionCatalogs, toolsCatalog, cliApps, mcpPresets };
}

export function useThreadSlashCommands(temporary: boolean, channelSession: boolean) {
  const { client, getToken } = useClient();
  const resource = slashCommandsRegistry.get(client);
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot,
  );
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;

  useEffect(() => {
    void resource.load(() => listSlashCommands(getTokenRef.current())).catch(() => {
      // Keep last cached commands (or empty list before first load) on transient failure.
    });
  }, [resource, snapshot.invalidation]);

  const slashCommands = snapshot.data ?? EMPTY_SLASH_COMMANDS;
  return useMemo(
    () => temporary
      ? slashCommands.filter(({ command }) => command === "/model" || command === "/stop")
      : channelSession
        ? slashCommands.filter(({ command }) => command !== "/new" && command !== "/restart" && command !== "/trigger")
        : slashCommands,
    [channelSession, slashCommands, temporary],
  );
}

const EMPTY_SLASH_COMMANDS: SlashCommand[] = [];
