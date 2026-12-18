import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { createClientKeyedSwrCache } from "@/lib/client-swr-cache";
import { useClient } from "@/providers/ClientProvider";
import { remoteAction, type SSHDiscovery } from "@/lib/remote-instances";
import { SSHHostPickerView, type SSHHostPickerViewProps } from "./SSHHostPickerView";

const SSH_DISCOVERY_TTL_MS = 30_000;
const SSH_DISCOVERY_MAX_FILES = 16;

const sshDiscoveryRegistry = createClientKeyedSwrCache<SSHDiscovery>({
  ttlMs: SSH_DISCOVERY_TTL_MS,
  maxEntries: SSH_DISCOVERY_MAX_FILES,
});

export function clearSSHDiscoveryCache(client: object): void {
  sshDiscoveryRegistry.peek(client)?.clear();
}

type SSHHostPickerProps = Pick<SSHHostPickerViewProps,
  "disabled" | "value" | "imported" | "suggestions" | "onChange" | "onBlur" | "inputRef"> & {
  configFile: string;
};

export function SSHHostPicker({ configFile, suggestions = true, ...props }: SSHHostPickerProps) {
  const { t } = useTranslation();
  const { client } = useClient();
  const cache = sshDiscoveryRegistry.get(client);
  const file = configFile.trim();

  const subscribe = useCallback(
    (listener: () => void) => cache.subscribe(file, listener),
    [cache, file],
  );
  const getSnapshot = useCallback(
    () => cache.getSnapshot(file),
    [cache, file],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const load = useCallback(async (path: string, options?: { force?: boolean }) => {
    try {
      await cache.load(
        path,
        async () => {
          const next = await remoteAction<SSHDiscovery>(client, "discover", { ssh_config: path });
          if (
            !next
            || !Array.isArray(next.hosts)
            || !Array.isArray(next.files)
            || typeof next.incomplete !== "boolean"
            || next.hosts.some((host) => (
              !host
              || typeof host.host !== "string"
              || typeof host.source !== "string"
              || typeof host.ssh_config !== "string"
            ))
          ) {
            throw new Error("discovery_failed");
          }
          return next;
        },
        { force: options?.force, bypassInFlight: options?.force },
      );
    } catch {
      // Handled via snapshot.error / retained cached hosts in KeyedSwrCache.
    }
  }, [cache, client]);

  useEffect(() => {
    if (!suggestions) return;
    if (cache.isFresh(file)) return;
    let started = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = client.onStatus((status) => {
      if (status === "open" && !started) {
        started = true;
        timer = setTimeout(() => { void load(file); }, file ? 300 : 0);
      }
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [cache, client, file, load, snapshot.invalidation, suggestions]);

  // Never select cached suggestions belonging to a different config file.
  const data = suggestions ? snapshot.data ?? null : null;
  const busy = suggestions && snapshot.pending;
  const error = suggestions && snapshot.error
    ? t(
        `remote.errors.${snapshot.error instanceof Error ? snapshot.error.message : "unknown"}`,
        { defaultValue: t("remote.discoveryError") },
      )
    : "";

  return <SSHHostPickerView {...props} suggestions={suggestions} customConfig={!!file}
    discovery={data} busy={busy} error={error} onRefresh={() => { void load(file, { force: true }); }} />;
}
