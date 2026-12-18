import { useEffect, useState } from "react";

import { AutomationRunDialogView, type AutomationRunRecord } from "./AutomationRunDialogView";
import { fetchAutomationRunResult } from "@/lib/api";
import {
  AUTOMATION_NULL_RESULT_TTL_MS,
  automationRunResultCache,
  automationRunResultKey,
} from "@/lib/settings-system-cache";
import type { SessionAutomationJob } from "@/lib/types";
import { useOptionalClient } from "@/providers/ClientProvider";

export function AutomationRunDialog({ token = "", job, run, locale, open, onOpenChange, onCloseAutoFocus }: {
  token?: string;
  job: SessionAutomationJob;
  run: AutomationRunRecord;
  locale: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const clientCtx = useOptionalClient();
  const client = clientCtx?.client ?? null;
  const getToken = clientCtx?.getToken;
  const effectiveToken = getToken ? getToken() : token;
  const [attempt, setAttempt] = useState(0);
  const kind = job.kind === "local_trigger" ? "local_trigger" : "cron";
  const cache = client ? automationRunResultCache.get(client) : null;
  const cacheKey = automationRunResultKey(kind, job.id, run.run_at_ms);
  const cachedSnapshot = cache && open && effectiveToken ? cache.getSnapshot(cacheKey) : null;
  const hasCachedResult = Boolean(
    attempt === 0
    && cache
    && cachedSnapshot?.hasData
    && cache.isFresh(cacheKey, cachedSnapshot.data !== null ? Infinity : AUTOMATION_NULL_RESULT_TTL_MS),
  );
  const resultKey = JSON.stringify([effectiveToken, kind, job.id, run.run_at_ms, attempt]);
  const [result, setResult] = useState<{
    key: string; status: "loading" | "loaded" | "error"; response: string | null;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    if (!effectiveToken) {
      setResult({ key: resultKey, status: "loaded", response: null });
      return;
    }
    if (hasCachedResult && cachedSnapshot) {
      setResult({ key: resultKey, status: "loaded", response: cachedSnapshot.data ?? null });
      return;
    }
    const controller = new AbortController();
    setResult({ key: resultKey, status: "loading", response: null });
    void fetchAutomationRunResult(effectiveToken, job.id, run.run_at_ms, kind, controller.signal)
      .then((payload) => {
        if (!controller.signal.aborted) {
          cache?.set(cacheKey, payload.response);
          setResult({ key: resultKey, status: "loaded", response: payload.response });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({ key: resultKey, status: "error", response: null });
        }
      });
    return () => controller.abort();
  }, [attempt, cache, cacheKey, cachedSnapshot, effectiveToken, hasCachedResult, job.id, kind, open, resultKey, run.run_at_ms]);

  const currentResult = result?.key === resultKey
    ? result
    : hasCachedResult && cachedSnapshot
      ? { status: "loaded" as const, response: cachedSnapshot.data ?? null }
      : null;

  return <AutomationRunDialogView job={job} run={run} locale={locale} open={open}
    result={currentResult ?? { status: "loading", response: null }}
    onRetry={() => setAttempt((value) => value + 1)}
    onOpenChange={onOpenChange} onCloseAutoFocus={onCloseAutoFocus} />;
}
