import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";

import { checkVersion, changeUpdateChannel, UPDATE_METHODS, type ReleaseStatus, type UpdateChannel, type UpdateMethod, type WebUIMutationTransport } from "@/lib/api";
import { registerClientCacheInvalidator } from "@/lib/client-swr-cache";

export const VERSION_CHECK_TTL_MS = 60_000;

export type VersionResult =
  | { type: "up-to-date" }
  | { type: "update"; latestVersion: string; pypiUrl?: string; releaseUrl?: string }
  | { type: "release-status"; state: ReleaseStatus["state"] }
  | { type: "error"; message: string }
  | null;

interface VersionCheckState {
  installationMethod: UpdateMethod | null;
  result: VersionResult;
  checking: boolean;
  dismissedVersion: string | null;
  check: (options?: { force?: boolean }) => Promise<void>;
  dismiss: () => void;
  releaseStatus: ReleaseStatus | null;
  canChangeChannel: boolean;
  changingChannel: boolean;
  channelError: string;
  changeChannel: (channel: UpdateChannel) => Promise<void>;
}

const VersionCheckContext = createContext<VersionCheckState | null>(null);

type TokenSource = string | (() => string);
const readToken = (source: TokenSource): string => (typeof source === "function" ? source() : source);

// Per-connection store: old responses can only update their original store.
// Changing credentials must not remount the application or discard chat drafts.
function createVersionCheck(tokenSource: TokenSource, channels: boolean, client?: WebUIMutationTransport) {
  let snapshot: Omit<VersionCheckState, "check" | "dismiss" | "changeChannel"> = {
    result: null, checking: false, dismissedVersion: null, installationMethod: null,
    releaseStatus: null, canChangeChannel: false, changingChannel: false, channelError: "",
  };
  let checkedAt = -Infinity;
  let revision = 0;
  let pending: Promise<void> | null = null;
  let pendingChannel: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((listener) => listener());
  };
  const hasKnownSuccess = () => snapshot.result !== null && snapshot.result.type !== "error";
  const isFresh = () => hasKnownSuccess() && Date.now() - checkedAt < VERSION_CHECK_TTL_MS;

  const runCheck = (force: boolean) => {
    if (pending) {
      if (force && !snapshot.checking) update({ checking: true });
      return pending;
    }
    if (!force && isFresh()) return Promise.resolve();
    const hadSuccess = hasKnownSuccess();
    const showChecking = force || !hadSuccess;
    const reqRevision = revision;
    if (showChecking) update({ checking: true });
    pending = (async () => {
      try {
        const response = await checkVersion(readToken(tokenSource), "", channels);
        if (channels && !response.releaseStatus) throw new Error("The gateway did not return its update channel. Check again.");
        if (reqRevision === revision) checkedAt = Date.now();
        update({ installationMethod: UPDATE_METHODS.find((method) => method === response.installation_method) ?? null });
        if (channels && response.releaseStatus) update({ releaseStatus: response.releaseStatus, canChangeChannel: response.can_change_channel === true });
        update({ result: response.updateAvailable
          ? { type: "update", ...response.updateAvailable }
          : response.releaseStatus && response.releaseStatus.state !== "current"
            ? { type: "release-status", state: response.releaseStatus.state }
            : { type: "up-to-date" } });
      } catch (error) {
        if (showChecking || !hasKnownSuccess()) {
          checkedAt = -Infinity;
          update({ result: { type: "error", message: (error as Error).message } });
        }
      } finally {
        pending = null;
        if (snapshot.checking) update({ checking: false });
      }
    })();
    return pending;
  };
  return {
    // Entering About during a save shares its post-mutation check, not an old-channel read.
    check: (options?: { force?: boolean }) => pendingChannel ?? runCheck(options?.force !== false),
    invalidate: () => {
      revision += 1;
      checkedAt = -Infinity;
    },
    changeChannel: (channel: UpdateChannel) => {
      if (!channels || !client || !snapshot.releaseStatus || !snapshot.canChangeChannel || snapshot.changingChannel || pending) return Promise.resolve();
      const previous = snapshot.releaseStatus;
      const channelRevision = previous.revision;
      update({ changingChannel: true, channelError: "", releaseStatus: { ...previous, channel } });
      pendingChannel = (async () => {
        try {
          const selection = await changeUpdateChannel(client, channel, channelRevision);
          checkedAt = -Infinity;
          update({ releaseStatus: { ...snapshot.releaseStatus!, ...selection }, result: null, dismissedVersion: null });
        } catch (error) {
          update({ channelError: (error as Error).message, releaseStatus: previous });
        } finally {
          // Also resolve a lost mutation response / another tab's newer revision.
          await runCheck(true);
          pendingChannel = null;
          update({ changingChannel: false });
        }
      })();
      return pendingChannel;
    },
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dismiss: () => {
      if (snapshot.result?.type === "update") update({ dismissedVersion: snapshot.result.latestVersion });
    },
  };
}

export function VersionCheckProvider({ token, getToken, authScope, channels = false, client, children }: {
  token: string;
  getToken?: () => string;
  authScope?: unknown;
  channels?: boolean;
  client?: WebUIMutationTransport;
  children: ReactNode;
}) {
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const readLatestToken = useCallback(() => getTokenRef.current?.() ?? tokenRef.current, []);
  const useLazyToken = authScope !== undefined;
  const pinnedToken = useLazyToken ? "" : token;
  const store = useMemo(
    () => createVersionCheck(useLazyToken ? readLatestToken : pinnedToken, channels, client),
    [authScope, channels, client, pinnedToken, readLatestToken, useLazyToken],
  );
  useEffect(() => {
    if (!client) return;
    return registerClientCacheInvalidator(client, store.invalidate);
  }, [client, store]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  return <VersionCheckContext.Provider value={{ ...snapshot, check: store.check, dismiss: store.dismiss, changeChannel: store.changeChannel }}>
    {children}
  </VersionCheckContext.Provider>;
}

export function useVersionCheck() {
  const value = useContext(VersionCheckContext);
  if (!value) throw new Error("useVersionCheck must be used within a VersionCheckProvider");
  return value;
}

export function useOptionalVersionCheck() {
  return useContext(VersionCheckContext);
}
