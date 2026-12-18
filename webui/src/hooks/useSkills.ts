import { useEffect, useState } from "react";

import { fetchSkills } from "@/lib/api";
import { registerClientCacheInvalidator } from "@/lib/client-swr-cache";
import {
  isSkillsPayload,
  SKILLS_CHANGED_EVENT,
  SKILLS_REFRESH_EVENT,
  type SkillsRefreshEventDetail,
} from "@/lib/skill-events";
import { SKILLS_PASSIVE_REFRESH_TTL_MS } from "@/lib/skills-cache";
import type { SkillSummary } from "@/lib/types";
import { useOptionalClient } from "@/providers/ClientProvider";

type SkillsState =
  | { status: "loading" | "error"; skills: null }
  | { status: "ready"; skills: SkillSummary[] };

const EMPTY_SKILLS: SkillSummary[] = [];

export function useSkills(getToken: () => string) {
  const clientCtx = useOptionalClient();
  const client = clientCtx?.client ?? null;
  const [state, setState] = useState<SkillsState>({ status: "loading", skills: null });

  useEffect(() => {
    let cancelled = false;
    let payloadVersion = 0;
    let refreshing = false;
    let refreshQueued = false;
    let lastUpdatedAt = -Infinity;

    const refresh = (passive = false) => {
      if (cancelled) return;
      if (passive && Date.now() - lastUpdatedAt < SKILLS_PASSIVE_REFRESH_TTL_MS) return;
      if (refreshing) {
        // The in-flight response may predate installation. Keep one trailing refresh.
        refreshQueued = true;
        return;
      }
      refreshing = true;
      refreshQueued = false;
      setState((current) => current.skills === null ? { status: "loading", skills: null } : current);
      const version = payloadVersion;
      fetchSkills(getToken())
        .then(({ skills: nextSkills }) => {
          if (!cancelled && version === payloadVersion) {
            lastUpdatedAt = Date.now();
            setState({ status: "ready", skills: nextSkills });
          }
        })
        .catch(() => {
          if (!cancelled && version === payloadVersion) {
            lastUpdatedAt = -Infinity;
            setState((current) => current.skills === null ? { status: "error", skills: null } : current);
          }
        })
        .finally(() => {
          refreshing = false;
          if (refreshQueued) refresh(false);
        });
    };

    const onSkillsChanged = (event: Event) => {
      const payload = (event as CustomEvent<unknown>).detail;
      if (!cancelled && isSkillsPayload(payload)) {
        payloadVersion += 1;
        lastUpdatedAt = Date.now();
        setState({ status: "ready", skills: payload.skills });
      }
    };

    const onSkillsRefresh = (event: Event) => {
      const detail = (event as CustomEvent<SkillsRefreshEventDetail | undefined>).detail;
      refresh(detail?.passive === true);
    };

    const unregisterInvalidator = client
      ? registerClientCacheInvalidator(client, () => {
          lastUpdatedAt = -Infinity;
          refresh(false);
        })
      : undefined;

    refresh(false);
    window.addEventListener(SKILLS_CHANGED_EVENT, onSkillsChanged);
    window.addEventListener(SKILLS_REFRESH_EVENT, onSkillsRefresh);
    return () => {
      cancelled = true;
      unregisterInvalidator?.();
      window.removeEventListener(SKILLS_CHANGED_EVENT, onSkillsChanged);
      window.removeEventListener(SKILLS_REFRESH_EVENT, onSkillsRefresh);
    };
  }, [client, getToken]);

  return {
    skills: state.skills ?? EMPTY_SKILLS,
    loading: state.status === "loading",
    error: state.status === "error",
  };
}
