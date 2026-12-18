import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useAutomaticModelAPI } from "@/components/settings/models/useAutomaticModelAPI";
import { ModelIdPicker } from "@/components/settings/shared/ModelControls";
import { AutomationChatBinding } from "@/components/settings/system/AutomationChatBinding";
import { AutomationDetailDialog } from "@/components/settings/system/AutomationsSettings";
import { AutomationRunDialog } from "@/components/settings/system/AutomationRunDialog";
import { useSessionAutomationJobs } from "@/hooks/useSessionAutomationJobs";
import { deleteSession, runAutomationAction } from "@/lib/api";
import { invalidateAutomaticModelApiCache } from "@/lib/automatic-model-api-cache";
import { invalidateClientCaches } from "@/lib/client-swr-cache";
import { SETTINGS_CACHE_TTL_MS } from "@/lib/endpoints/settings";
import { getClientFilePreviewResource } from "@/lib/file-preview-resource";
import type { NanobotClient } from "@/lib/nanobot-client";
import { invalidateProviderModelCatalog } from "@/lib/provider-model-catalog";
import { automationChatsCache, automationsCache } from "@/lib/settings-system-cache";
import type {
  AutomationChatsPayload,
  AutomationsPayload,
  NanobotFeatureInfo,
  ProviderModelsPayload,
  SessionAutomationJob,
} from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";
import {
  installSettingsViewTestHooks,
  jsonResponse,
  openPopover,
  renderSettingsView,
  settingsPayload,
} from "@/tests/settings-test-utils";

const discordChannel: NanobotFeatureInfo = {
  name: "discord",
  display_name: "Discord",
  type: "channel",
  installed: true,
  configured: false,
  enabled: false,
  ready: false,
  status: "not_enabled",
  install_supported: true,
  requires_restart: false,
};

const langfuseFeature: NanobotFeatureInfo = {
  name: "langfuse",
  display_name: "Langfuse",
  type: "observability",
  installed: true,
  configured: false,
  enabled: false,
  ready: false,
  status: "installed",
  install_supported: true,
  requires_restart: false,
};

const sampleJob: SessionAutomationJob = {
  id: "daily-brief",
  name: "Daily Brief",
  enabled: true,
  chat_binding_revision: "rev-1",
  schedule: { kind: "every", every_ms: 60_000 },
  payload: { message: "Summarize updates" },
  state: {},
  origin: { channel: "websocket", session_key: "websocket:chat-1" },
};

function makeClient() {
  return {
    status: "open",
    onStatus: (handler: (status: "open") => void) => {
      handler("open");
      return () => {};
    },
    requestMutation: vi.fn(),
  } as unknown as NanobotClient;
}

describe("Settings SWR caches", () => {
  installSettingsViewTestHooks();

  it("reuses settings snapshot, nanobot features, and automations across Settings exit/re-entry without skeleton flicker", async () => {
    const client = makeClient();
    const automationsPayload: AutomationsPayload = { jobs: [sampleJob] };
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return Promise.resolve(jsonResponse(settingsPayload()));
      if (url === "/api/settings/nanobot-features") {
        return Promise.resolve(jsonResponse({ features: [discordChannel, langfuseFeature], enabled_count: 0 }));
      }
      if (url === "/api/webui/automations") {
        return Promise.resolve(jsonResponse(automationsPayload));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. Load Channels (populates /api/settings and /api/settings/nanobot-features).
    const first = renderSettingsView({ client, initialSection: "channels", initialSettings: settingsPayload() });
    await screen.findByRole("button", { name: "View Discord settings" });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/settings")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/settings/nanobot-features")).toHaveLength(1);
    first.unmount();

    // 2. Re-enter Channels within TTL: zero skeleton flicker, zero redundant /api/settings or features fetches.
    const second = renderSettingsView({ client, initialSection: "channels", initialSettings: settingsPayload() });
    expect(screen.queryByRole("status", { name: "Loading channels" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View Discord settings" })).toBeInTheDocument();
    await act(async () => {});
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/settings")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/settings/nanobot-features")).toHaveLength(1);
    second.unmount();

    // 3. Open Runtime: Langfuse renders Needs setup immediately without spinner or extra features fetch.
    const runtimeView = renderSettingsView({ client, initialSection: "runtime", initialSettings: settingsPayload() });
    expect(screen.getByText("Needs setup")).toBeInTheDocument();
    await act(async () => {});
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/settings/nanobot-features")).toHaveLength(1);
    runtimeView.unmount();

    // 4. Open Automations, leave, and re-enter within 5s TTL: zero skeleton and zero extra automations fetch.
    const autoFirst = renderSettingsView({ client, initialSection: "automations", initialSettings: settingsPayload() });
    await act(async () => {});
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/webui/automations")).toHaveLength(1);
    autoFirst.unmount();

    const autoSecond = renderSettingsView({ client, initialSection: "automations", initialSettings: settingsPayload() });
    expect(screen.queryByRole("status", { name: "Loading automations..." })).not.toBeInTheDocument();
    await act(async () => {});
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/webui/automations")).toHaveLength(1);

    // 5. Gateway reconnect invalidates settings and automations while keeping UI mounted.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + SETTINGS_CACHE_TTL_MS + 1);
    try {
      await act(async () => {
        invalidateClientCaches(client);
      });
      await act(async () => {});
      expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/webui/automations")).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
      autoSecond.unmount();
    }
  });

  it("caches automation run results and chat bindings per client across dialog close/reopen", async () => {
    const client = makeClient();
    const run = { run_at_ms: 1000, status: "ok", duration_ms: 1200 };
    const chatsPayload: AutomationChatsPayload = {
      revision: "rev-1",
      current: { id: "websocket:chat-1", title: "Chat 1", channel: "websocket" },
      chats: [{ id: "websocket:chat-1", title: "Chat 1", channel: "websocket" }],
    };
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/webui/automations/result")) {
        return Promise.resolve(jsonResponse({ response: "Cached output" }));
      }
      if (url.includes("/api/webui/automations/chats")) {
        return Promise.resolve(jsonResponse(chatsPayload));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    // Run dialog: first open fetches, second open hits cache immediately.
    const runFirst = render(
      <ClientProvider client={client} token="tok">
        <AutomationRunDialog
          token="tok"
          job={sampleJob}
          run={run}
          locale="en"
          open
          onOpenChange={vi.fn()}
          onCloseAutoFocus={vi.fn()}
        />
      </ClientProvider>,
    );
    expect(await screen.findByText("Cached output")).toBeVisible();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/automations/result"))).toHaveLength(1);
    runFirst.unmount();

    const runSecond = render(
      <ClientProvider client={client} token="tok">
        <AutomationRunDialog
          token="tok"
          job={sampleJob}
          run={run}
          locale="en"
          open
          onOpenChange={vi.fn()}
          onCloseAutoFocus={vi.fn()}
        />
      </ClientProvider>,
    );
    expect(screen.queryByText("Loading response")).not.toBeInTheDocument();
    expect(await screen.findByText("Cached output")).toBeVisible();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/automations/result"))).toHaveLength(1);
    runSecond.unmount();

    // Chat binding: first mount fetches, remount with same chat_binding_revision skips fetch.
    const bindingFirst = render(
      <ClientProvider client={client} token="tok">
        <AutomationChatBinding job={sampleJob} token="tok" onSave={vi.fn()}>
          {(picker) => <div>{picker}</div>}
        </AutomationChatBinding>
      </ClientProvider>,
    );
    await waitFor(() => expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/automations/chats")),
    ).toHaveLength(1));
    bindingFirst.unmount();

    const bindingSecond = render(
      <ClientProvider client={client} token="tok">
        <AutomationChatBinding job={sampleJob} token="tok" onSave={vi.fn()}>
          {(picker) => <div>{picker}</div>}
        </AutomationChatBinding>
      </ClientProvider>,
    );
    await act(async () => {});
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/automations/chats"))).toHaveLength(1);
    bindingSecond.unmount();

    // Changing chat_binding_revision forces a fresh read.
    const bindingChanged = render(
      <ClientProvider client={client} token="tok">
        <AutomationChatBinding job={{ ...sampleJob, chat_binding_revision: "rev-2" }} token="tok" onSave={vi.fn()}>
          {(picker) => <div>{picker}</div>}
        </AutomationChatBinding>
      </ClientProvider>,
    );
    await waitFor(() => expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/automations/chats")),
    ).toHaveLength(2));
    bindingChanged.unmount();
  });

  it("keeps provider model catalog warm across new settings objects and clears it on explicit provider invalidation", async () => {
    const client = makeClient();
    const modelsPayload: ProviderModelsPayload = {
      provider: "deepseek",
      label: "DeepSeek",
      status: "available",
      catalog_kind: "official",
      models: [{ id: "deepseek-chat", label: "DeepSeek Chat" }],
      model_count: 1,
    };
    const fetchMock = vi.fn(async () => jsonResponse(modelsPayload));
    vi.stubGlobal("fetch", fetchMock);

    const makeSettings = () => ({
      ...settingsPayload(),
      providers: [{
        name: "deepseek",
        label: "DeepSeek",
        configured: true,
        auth_type: "api_key" as const,
        model_catalog: "official" as const,
      }],
    });

    const first = render(
      <ClientProvider client={client} token="tok">
        <ModelIdPicker token="tok" settings={makeSettings()} provider="deepseek" value="" showProviderLogos onChange={vi.fn()} />
      </ClientProvider>,
    );
    await openPopover(screen.getByRole("combobox", { name: "Select model" }));
    expect(await screen.findByRole("option", { name: /DeepSeek Chat/ })).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.unmount();

    // Remount with a fresh settings object (simulating Settings re-entry or unrelated save): no skeleton, no refetch.
    const second = render(
      <ClientProvider client={client} token="tok">
        <ModelIdPicker token="tok" settings={makeSettings()} provider="deepseek" value="" showProviderLogos onChange={vi.fn()} />
      </ClientProvider>,
    );
    await openPopover(screen.getByRole("combobox", { name: "Select model" }));
    expect(screen.queryByRole("status", { name: "Loading models" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /DeepSeek Chat/ })).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    second.unmount();

    // Explicit provider invalidation (e.g. after provider save or OAuth re-login) fetches fresh models.
    invalidateProviderModelCatalog(client, "deepseek");
    const third = render(
      <ClientProvider client={client} token="tok">
        <ModelIdPicker token="tok" settings={makeSettings()} provider="deepseek" value="" showProviderLogos onChange={vi.fn()} />
      </ClientProvider>,
    );
    await openPopover(screen.getByRole("combobox", { name: "Select model" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    third.unmount();
  });

  it("caches automatic model API resolution across Advanced dialog reopen and invalidates on provider change", async () => {
    vi.useFakeTimers();
    const client = makeClient();
    const fetchMock = vi.fn(async () => jsonResponse({ provider: "openai", api: "responses" }));
    vi.stubGlobal("fetch", fetchMock);
    const providers = [{
      name: "openai",
      label: "OpenAI",
      configured: true,
      auth_type: "api_key" as const,
      model_catalog: "official" as const,
    }];
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ClientProvider client={client} token="tok">{children}</ClientProvider>
    );

    const first = renderHook(
      () => useAutomaticModelAPI({
        token: "tok",
        provider: "openai",
        model: "gpt-5",
        reasoningEffort: "medium",
        providers,
        editorOpen: true,
      }),
      { wrapper },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(first.result.current?.api).toBe("responses");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.unmount();

    // Remounting renders cached value synchronously on first paint with zero fetch.
    const second = renderHook(
      () => useAutomaticModelAPI({
        token: "tok",
        provider: "openai",
        model: "gpt-5",
        reasoningEffort: "medium",
        providers: [{ ...providers[0] }],
        editorOpen: true,
      }),
      { wrapper },
    );
    expect(second.result.current?.api).toBe("responses");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Explicit invalidation triggers background revalidation without losing cached value.
    act(() => { invalidateAutomaticModelApiCache(client); });
    expect(second.result.current?.api).toBe("responses");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    second.unmount();
    cleanup();
  });

  it("synchronizes unmounted automation caches across Chat <-> Automations and evicts unmounted session caches on deleteSession", async () => {
    const client = makeClient();
    const requestMutation = vi.mocked(client.requestMutation);
    let jobs: SessionAutomationJob[] = [sampleJob];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return Promise.resolve(jsonResponse(settingsPayload()));
      if (url === "/api/webui/automations") return Promise.resolve(jsonResponse({ jobs }));
      if (url.includes("/api/sessions/") && url.endsWith("/automations")) {
        return Promise.resolve(jsonResponse({ jobs }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    // Repro A (Chat -> Automations while SettingsView is unmounted):
    const autoView = renderSettingsView({ client, initialSection: "automations", initialSettings: settingsPayload() });
    await act(async () => {});
    expect(automationsCache.peek(client)?.peek()?.jobs).toHaveLength(1);
    autoView.unmount();

    jobs = [];
    requestMutation.mockResolvedValueOnce({ jobs: [] });
    await runAutomationAction(client, "delete", sampleJob.id, { excludeSessionKey: "websocket:chat-1" });
    expect(automationsCache.peek(client)?.peek()?.jobs).toEqual([]);

    // Repro B (Automations -> Chat while SessionInfoPopover is unmounted):
    jobs = [sampleJob];
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ClientProvider client={client} token="tok">{children}</ClientProvider>
    );
    const popoverFirst = renderHook(
      () => useSessionAutomationJobs(true, "tok", "websocket:chat-1", client),
      { wrapper },
    );
    await waitFor(() => expect(popoverFirst.result.current.jobs).toHaveLength(1));
    const beforeMutateCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/sessions/")).length;
    popoverFirst.unmount();

    const updatedJob = { ...sampleJob, enabled: false };
    jobs = [updatedJob];
    requestMutation.mockResolvedValueOnce({ jobs: [updatedJob] });
    await runAutomationAction(client, "disable", sampleJob.id);

    const popoverReopen = renderHook(
      () => useSessionAutomationJobs(true, "tok", "websocket:chat-1", client),
      { wrapper },
    );
    await waitFor(() => expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/sessions/")).length,
    ).toBe(beforeMutateCalls + 1));
    await waitFor(() => expect(popoverReopen.result.current.jobs[0]?.enabled).toBe(false));
    popoverReopen.unmount();

    // Defect #2: Unmounted per-session previews + session jobs + automations cache evicted on deleteSession.
    const previewResource = getClientFilePreviewResource(client, "websocket:chat-1", async () => ({
      kind: "text",
      path: "/tmp/note.md",
      relative_path: "note.md",
      display_path: "note.md",
      project_path: "/tmp",
      size: 5,
      language: "markdown",
      content: "hello",
      truncated: false,
    }));
    await previewResource.load("/tmp/note.md");
    expect(previewResource.peek("/tmp/note.md")).toBeDefined();
    expect(automationsCache.peek(client)?.isFresh()).toBe(true);

    requestMutation.mockResolvedValueOnce({ deleted: true });
    await deleteSession(client, "websocket:chat-1", { confirmedAutomationIds: [sampleJob.id] });
    expect(previewResource.peek("/tmp/note.md")).toBeUndefined();
    expect(automationsCache.peek(client)?.isFresh()).toBe(false);
  });

  it("keeps AutomationChatBinding cache invalidated after async onSaved under React 18 batching", async () => {
    const client = makeClient();
    const chat1 = { id: "websocket:chat-1", title: "Chat 1", channel: "websocket" };
    const chat2 = { id: "websocket:chat-2", title: "Chat 2", channel: "websocket" };
    let chatsCalls = 0;
    let resolveReload!: (response: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/webui/automations/chats")) {
        chatsCalls += 1;
        if (chatsCalls === 1) {
          return Promise.resolve(jsonResponse({
            revision: "rev-1",
            current: chat1,
            chats: [chat1, chat2],
          }));
        }
        return new Promise<Response>((resolve) => { resolveReload = resolve; });
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    let resolveSave!: () => void;
    const onSave = vi.fn(() => new Promise<void>((resolve) => { resolveSave = resolve; }));

    render(
      <ClientProvider client={client} token="tok">
        <AutomationDetailDialog
          open
          token="tok"
          job={sampleJob}
          locale="en"
          actionKey={null}
          error={null}
          onChangeChat={onSave}
          onOpenChange={vi.fn()}
          onAction={vi.fn()}
          onRequestEdit={vi.fn()}
          onRequestDelete={vi.fn()}
        />
      </ClientProvider>,
    );
    await waitFor(() => expect(chatsCalls).toBe(1));
    expect(automationChatsCache.peek(client)?.isFresh(sampleJob.id)).toBe(true);

    // Open Select and pick Chat 2, then confirm the change button.
    const control = await screen.findByRole("combobox", { name: "Linked chat" });
    await waitFor(() => expect(control).toBeEnabled());
    fireEvent.keyDown(control, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: /Chat 2/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm change" }));
    await act(async () => { resolveSave(); });

    // Under React 18 batching, onSaved must keep the cache invalidated (not re-marked fresh) and trigger reload.
    expect(automationChatsCache.peek(client)?.isFresh(sampleJob.id)).toBe(false);
    expect(automationChatsCache.peek(client)?.peek(sampleJob.id)?.current?.id).toBe("websocket:chat-2");
    await waitFor(() => expect(chatsCalls).toBe(2));

    await act(async () => {
      resolveReload(jsonResponse({ revision: "rev-2", current: chat2, chats: [chat1, chat2] }));
    });
    expect(automationChatsCache.peek(client)?.peek(sampleJob.id)?.revision).toBe("rev-2");
  });
});
