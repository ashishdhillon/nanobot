import type {
  PromotedSubagentChat, SubagentTaskSnapshot, SubagentTasksPayload, WebuiThreadPersistedPayload,
} from "../types";
import { fetchWithTimeout } from "../http";
import { isSubagentTask } from "../subagent-tasks";
import { ApiError, request, type WebUIMutationTransport, mutation } from "./transport";
import { isRecord, parseWebuiThreadPayload } from "./history";

export interface FetchSubagentThreadOptions {
  signal?: AbortSignal;
  revision?: string;
  cached?: WebuiThreadPersistedPayload;
}

export async function fetchSubagentTasks(
  token: string,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<SubagentTasksPayload> {
  const payload = await request<unknown>(
    `/api/sessions/${encodeURIComponent(sessionKey)}/subagents`,
    token,
    { signal, cache: "no-store" },
  );
  if (
    !isRecord(payload)
    || !Array.isArray(payload.tasks)
    || !payload.tasks.every(isSubagentTask)
    || new Set(payload.tasks.map((task) => task.task_id)).size !== payload.tasks.length
  ) {
    throw new Error("Invalid subagent tasks response");
  }
  return { tasks: payload.tasks };
}

export async function fetchSubagentThread(
  token: string,
  sessionKey: string,
  taskId: string,
  signalOrOptions?: AbortSignal | FetchSubagentThreadOptions,
): Promise<WebuiThreadPersistedPayload> {
  const options: FetchSubagentThreadOptions = signalOrOptions instanceof AbortSignal
    ? { signal: signalOrOptions }
    : (signalOrOptions ?? {});
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (options.revision) {
    headers["If-None-Match"] = `"${options.revision}"`;
  }
  const res = await fetchWithTimeout(
    `/api/sessions/${encodeURIComponent(sessionKey)}/subagents/${encodeURIComponent(taskId)}/webui-thread`,
    {
      headers,
      credentials: "same-origin",
      cache: "no-store",
      signal: options.signal,
    },
  );
  if (res.status === 304 && options.cached) {
    return options.cached;
  }
  if (!res.ok) {
    const text = typeof res.text === "function" ? (await res.text()).trim() : "";
    let message = text;
    if (text.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error.trim()) {
          message = parsed.error.trim();
        }
      } catch {
        // Keep raw gateway text when error body is not valid JSON.
      }
    }
    throw new ApiError(res.status, message || `HTTP ${res.status}`);
  }
  return parseWebuiThreadPayload(await res.json());
}

export async function promoteSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  taskId: string,
): Promise<PromotedSubagentChat> {
  const res = await mutation<Record<string, unknown>>(transport, "subagent.promote", {
    session_key: sessionKey,
    task_id: taskId,
  });
  if (
    !isRecord(res)
    || typeof res.chat_id !== "string"
    || !res.chat_id
    || typeof res.session_key !== "string"
    || !res.session_key
    || typeof res.parent_session_key !== "string"
    || !isSubagentTask(res.task)
    || res.task.task_id !== taskId
  ) {
    throw new Error("Invalid subagent promotion response");
  }
  return res as unknown as PromotedSubagentChat;
}

export async function cancelSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  taskId: string,
): Promise<SubagentTaskSnapshot> {
  const body = await mutation<Record<string, unknown>>(transport, "subagent.cancel", {
    session_key: sessionKey,
    task_id: taskId,
  });
  const task = isRecord(body) ? body.task : body;
  if (!isSubagentTask(task) || task.task_id !== taskId) {
    throw new Error("Invalid subagent cancellation response");
  }
  return task;
}
