import { useEffect, useState, type ReactNode } from "react";

import { AutomationChatBindingView, type AutomationChatNames, type ChangeAutomationChat } from "./AutomationChatBindingView";
import { AUTOMATION_BINDINGS_CHANGED, fetchAutomationChats } from "@/lib/api";
import { readLocalPreferences } from "@/lib/local-preferences";
import { automationChatsCache } from "@/lib/settings-system-cache";
import type { AutomationChatsPayload, SessionAutomationJob } from "@/lib/types";
import { useOptionalClient } from "@/providers/ClientProvider";

export type { AutomationChatNames, ChangeAutomationChat } from "./AutomationChatBindingView";

export function AutomationChatBinding({ job, token, chatNames, onSave, children }: {
  job: SessionAutomationJob; token: string; onSave: ChangeAutomationChat;
  chatNames?: AutomationChatNames;
  children: (picker: ReactNode) => ReactNode;
}) {
  const clientCtx = useOptionalClient();
  const client = clientCtx?.client ?? null;
  const getToken = clientCtx?.getToken;
  const cache = client ? automationChatsCache.get(client) : null;
  const [data, setData] = useState<AutomationChatsPayload | null>(() => cache?.peek(job.id) ?? null);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!cache) return;
    const onBindingsChanged = () => {
      cache.invalidate(job.id);
      setReload((value) => value + 1);
    };
    window.addEventListener(AUTOMATION_BINDINGS_CHANGED, onBindingsChanged);
    return () => window.removeEventListener(AUTOMATION_BINDINGS_CHANGED, onBindingsChanged);
  }, [cache, job.id]);

  useEffect(() => {
    const cached = cache?.peek(job.id) ?? null;
    const revisionMatches = Boolean(cached && cached.revision === job.chat_binding_revision);
    if (cached) {
      setData((current) => current ?? cached);
    }
    if (revisionMatches && cache?.isFresh(job.id) && reload === 0) {
      setData(cached);
      setLoadError(false);
      return;
    }

    const controller = new AbortController();
    setLoadError(false);
    const activeToken = getToken ? getToken() : token;
    const request = cache
      ? cache.load(
          job.id,
          () => fetchAutomationChats(activeToken, job.id, controller.signal),
          { force: reload > 0 || !revisionMatches },
        )
      : fetchAutomationChats(activeToken, job.id, controller.signal);

    void request.then((value) => {
      if (!controller.signal.aborted) setData(value);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort();
  }, [cache, getToken, token, job.id, job.chat_binding_revision, reload]);

  return <AutomationChatBindingView job={job} data={data} loadError={loadError}
    chatNames={chatNames} showBrandLogos={readLocalPreferences().brandLogos} onSave={onSave}
    onReload={() => setReload(value => value + 1)} onSaved={target => {
      const current = cache?.peek(job.id) ?? data;
      if (current && cache) {
        cache.set(job.id, { ...current, current: target });
        cache.invalidate(job.id);
      }
      setData(previous => previous ? { ...previous, current: target } : previous);
      setReload(value => value + 1);
    }}>{children}</AutomationChatBindingView>;
}
