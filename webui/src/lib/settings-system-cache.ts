import {
  createClientKeyedSwrCache,
  createClientSwrResource,
} from "./client-swr-cache";
import type {
  AutomationChatsPayload,
  AutomationsPayload,
  NanobotFeaturesPayload,
} from "./types";

export const NANOBOT_FEATURES_TTL_MS = 30_000;
export const NANOBOT_FEATURES_CHANNELS_TTL_MS = 5_000;
export const AUTOMATIONS_TTL_MS = 5_000;
export const AUTOMATION_CHATS_TTL_MS = 30_000;
export const AUTOMATION_NULL_RESULT_TTL_MS = 30_000;

export const nanobotFeaturesCache = createClientSwrResource<NanobotFeaturesPayload>({
  ttlMs: NANOBOT_FEATURES_TTL_MS,
});

export const automationsCache = createClientSwrResource<AutomationsPayload>({
  ttlMs: AUTOMATIONS_TTL_MS,
});

export const automationRunResultCache = createClientKeyedSwrCache<string | null>({
  ttlMs: Infinity,
  maxEntries: 64,
});

export const automationChatsCache = createClientKeyedSwrCache<AutomationChatsPayload>({
  ttlMs: AUTOMATION_CHATS_TTL_MS,
  maxEntries: 64,
});

export function automationRunResultKey(kind: "cron" | "local_trigger", jobId: string, runAtMs: number): string {
  return `${kind}:${jobId}:${runAtMs}`;
}

export function invalidateAutomationsCache(client: object): void {
  automationsCache.peek(client)?.invalidate();
}

export function invalidateAutomationChatsCache(client: object, jobId?: string): void {
  automationChatsCache.peek(client)?.invalidate(jobId);
}

export function evictAutomationJobCaches(client: object, jobId: string): void {
  automationChatsCache.peek(client)?.delete(jobId);
  const runCache = automationRunResultCache.peek(client);
  if (runCache) {
    // Run keys include run_at_ms; invalidating avoids stale responses if a job id is reused.
    runCache.invalidate();
  }
}
