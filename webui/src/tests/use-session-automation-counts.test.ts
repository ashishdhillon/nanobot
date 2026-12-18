import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useSessionAutomationCounts } from "@/hooks/useSessionAutomationCounts";
import * as api from "@/lib/api";
import { invalidateClientCaches } from "@/lib/client-swr-cache";
import { NanobotClient } from "@/lib/nanobot-client";
import { ClientProvider } from "@/providers/ClientProvider";

const getToken = () => "token";
const transport = { requestMutation: vi.fn().mockResolvedValue({ jobs: [] }) };

function createClientWrapper() {
  const client = new NanobotClient({ url: "ws://localhost:8765", reconnect: false });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(ClientProvider, { client, token: "token", children });
  return { client, wrapper };
}

describe("useSessionAutomationCounts", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("keeps the latest bindings if a job moves while the first read is pending", async () => {
    let finish!: (counts: ReadonlyMap<string, number>) => void;
    const fetch = vi.spyOn(api, "fetchSessionAutomationCounts")
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue(new Map([["websocket:new", 2]]));
    const { result } = renderHook(() => useSessionAutomationCounts(getToken, true));
    expect(result.current.counts).toBeNull();
    await act(async () => { await api.changeAutomationChat(transport, "job", { target_id: "new", revision: "old", message: "task" }); });
    await waitFor(() => expect(result.current.counts?.get("websocket:new")).toBe(2));
    expect(fetch.mock.calls[0][1].aborted).toBe(true);
    await act(async () => finish(new Map()));
    expect(result.current.counts?.get("websocket:new")).toBe(2);
  });

  it("invalidates a known zero on successful mutation, fails closed, and retries on focus", async () => {
    const fetch = vi.spyOn(api, "fetchSessionAutomationCounts").mockResolvedValueOnce(new Map())
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Map([["websocket:new", 1]]));
    const { result, rerender } = renderHook((enabled) => useSessionAutomationCounts(getToken, enabled), { initialProps: false });
    expect(fetch).not.toHaveBeenCalled();
    rerender(true);
    await waitFor(() => expect(result.current.counts?.size).toBe(0));
    await act(async () => {
      await api.changeAutomationChat(transport, "job", { target_id: "new", revision: "old", message: "task" });
    });
    expect(result.current.counts).toBeNull();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(result.current.counts?.get("websocket:new")).toBe(1);
  });

  it("retains cached counts across passive active toggles within TTL and lets explicit refresh bypass TTL", async () => {
    const fetch = vi.spyOn(api, "fetchSessionAutomationCounts")
      .mockResolvedValueOnce(new Map([["websocket:a", 1]]))
      .mockResolvedValueOnce(new Map([["websocket:a", 3]]));
    const { wrapper } = createClientWrapper();
    const { result, rerender } = renderHook(
      (enabled) => useSessionAutomationCounts(getToken, enabled),
      { initialProps: true, wrapper },
    );
    await waitFor(() => expect(result.current.counts?.get("websocket:a")).toBe(1));
    expect(fetch).toHaveBeenCalledTimes(1);

    rerender(false);
    expect(result.current.counts?.get("websocket:a")).toBe(1);

    rerender(true);
    expect(result.current.counts?.get("websocket:a")).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);

    const refreshed = await act(async () => result.current.refresh());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(refreshed?.get("websocket:a")).toBe(3);
    expect(result.current.counts?.get("websocket:a")).toBe(3);
  });

  it("clears cached counts when bindings change while inactive and reloads on reactivation", async () => {
    const fetch = vi.spyOn(api, "fetchSessionAutomationCounts")
      .mockResolvedValueOnce(new Map([["websocket:a", 1]]))
      .mockResolvedValueOnce(new Map([["websocket:a", 2]]));
    const { wrapper } = createClientWrapper();
    const { result, rerender } = renderHook(
      (enabled) => useSessionAutomationCounts(getToken, enabled),
      { initialProps: true, wrapper },
    );
    await waitFor(() => expect(result.current.counts?.get("websocket:a")).toBe(1));

    rerender(false);
    await act(async () => {
      await api.changeAutomationChat(transport, "job", { target_id: "a", revision: "old", message: "task" });
    });
    expect(result.current.counts).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);

    rerender(true);
    await waitFor(() => expect(result.current.counts?.get("websocket:a")).toBe(2));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shares cache across remounts on the same client and revalidates without blanking on client invalidation", async () => {
    let finishRevalidate!: (counts: ReadonlyMap<string, number>) => void;
    const fetch = vi.spyOn(api, "fetchSessionAutomationCounts")
      .mockResolvedValueOnce(new Map([["websocket:a", 1]]))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRevalidate = resolve; }));
    const { client, wrapper } = createClientWrapper();
    const first = renderHook(() => useSessionAutomationCounts(getToken, true), { wrapper });
    await waitFor(() => expect(first.result.current.counts?.get("websocket:a")).toBe(1));
    first.unmount();

    const second = renderHook(() => useSessionAutomationCounts(getToken, true), { wrapper });
    expect(second.result.current.counts?.get("websocket:a")).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);

    act(() => invalidateClientCaches(client));
    expect(second.result.current.counts?.get("websocket:a")).toBe(1);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    await act(async () => finishRevalidate(new Map([["websocket:a", 4]])));
    expect(second.result.current.counts?.get("websocket:a")).toBe(4);
  });
});
