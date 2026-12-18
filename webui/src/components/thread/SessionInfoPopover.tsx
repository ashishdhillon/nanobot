import { useCallback, useState } from "react";

import type { AutomationAction } from "@/components/settings/system/AutomationsSettings";
import { SessionInfoPopoverView } from "@/components/thread/SessionInfoPopoverView";
import {
  patchSessionAutomationJobs,
  useSessionAutomationJobs,
} from "@/hooks/useSessionAutomationJobs";
import { runAutomationAction, updateAutomation } from "@/lib/api";
import type { WebUIMutationTransport } from "@/lib/api";
import type { AutomationUpdatePayload, SessionAutomationJob } from "@/lib/types";

interface SessionInfoPopoverProps {
  client: WebUIMutationTransport;
  sessionKey: string;
  token: string;
}

export function SessionInfoPopover({ client, sessionKey, token }: SessionInfoPopoverProps) {
  const [surfacesOpen, setSurfacesOpen] = useState(false);
  const { jobs, loading, loadFailed, now } = useSessionAutomationJobs(
    surfacesOpen,
    token,
    sessionKey,
    client,
  );
  const act = useCallback(async (action: AutomationAction, job: SessionAutomationJob) => {
    const nextJobs = (
      await runAutomationAction(client, action, job.id, { excludeSessionKey: sessionKey })
    ).jobs;
    patchSessionAutomationJobs(client, sessionKey, job.id, nextJobs, action === "delete");
    return nextJobs;
  }, [client, sessionKey]);
  const edit = useCallback(async (job: SessionAutomationJob, values: AutomationUpdatePayload) => {
    const nextJobs = (
      await updateAutomation(client, job.id, values, { excludeSessionKey: sessionKey })
    ).jobs;
    patchSessionAutomationJobs(client, sessionKey, job.id, nextJobs);
    return nextJobs;
  }, [client, sessionKey]);
  return <SessionInfoPopoverView jobs={jobs} loading={loading} loadFailed={loadFailed} now={now}
    onAction={act} onEdit={edit} onSurfacesOpenChange={setSurfacesOpen} calendarHref="#/automations" />;
}
