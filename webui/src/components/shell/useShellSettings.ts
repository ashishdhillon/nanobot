import { useEffect, useRef, useState } from "react";
import { type ShellView } from "@/shell-route";
import type { SettingsPayload } from "@/lib/types";
import {
  getCachedSettings,
  loadCachedSettings,
  subscribeSettingsCache,
} from "@/lib/endpoints/settings";
import type { NanobotClient } from "@/lib/nanobot-client";

interface ShellSettingsOptions {
  client: NanobotClient;
  getToken: () => string;
  view: ShellView;
}

export function useShellSettings({ client, getToken, view }: ShellSettingsOptions) {
  const [settingsSnapshot, setSettingsSnapshot] = useState<SettingsPayload | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const settingsSnapshotRef = useRef(settingsSnapshot);
  settingsSnapshotRef.current = settingsSnapshot;
  const settingsOwnsSnapshot = view === "settings" || view === "apps" || view === "automations";
  const settingsRefreshGenerationRef = useRef(0);

  useEffect(() => {
    return subscribeSettingsCache(client, () => {
      const latest = getCachedSettings(client);
      if (latest && latest !== settingsSnapshotRef.current) {
        setSettingsSnapshot(latest);
      }
    });
  }, [client]);

  useEffect(() => {
    if (settingsOwnsSnapshot || settingsSnapshotRef.current !== null) {
      setSettingsLoading(false);
      return;
    }
    let cancelled = false;
    const requestGeneration = settingsRefreshGenerationRef.current;
    setSettingsLoading(true);
    loadCachedSettings(client, getToken)
      .then((payload) => {
        if (!cancelled && requestGeneration === settingsRefreshGenerationRef.current) {
          setSettingsSnapshot(payload);
        }
      })
      .catch(() => {
        if (!cancelled && requestGeneration === settingsRefreshGenerationRef.current) {
          setSettingsSnapshot(null);
        }
      })
      .finally(() => {
        if (!cancelled) setSettingsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, getToken, settingsOwnsSnapshot]);

  return {
    settingsSnapshot, setSettingsSnapshot, settingsLoading, settingsRefreshGenerationRef,
  };
}
