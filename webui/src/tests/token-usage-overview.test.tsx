import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenUsageOverview } from "@/components/settings/TokenUsageOverview";
import { TokenUsagePage } from "@/components/settings/TokenUsagePage";
import { invalidateClientCaches } from "@/lib/client-swr-cache";

let client = {};
const getToken = () => "tok";
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client, getToken }) }));

const overview = { days: [], revision: "overview" };
const models = { ...overview, revision: "models", providers_30d: [], model_days_30d: [] };
const json = (value: unknown) => ({ ok: true, status: 200, json: async () => value }) as Response;

async function settle() {
  await act(async () => {});
}

describe("Token usage loading", () => {
  beforeEach(() => {
    client = {};
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T12:00:00Z"));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("polls conditionally and loads models only while details are open", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.headers as Record<string, string>)["If-None-Match"]) {
        return { status: 304 } as Response;
      }
      return json(String(_input).includes("details=true") ? models : overview);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(<TokenUsageOverview />);
    await settle();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/settings/usage"]);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/usage", expect.objectContaining({
      headers: { Authorization: "Bearer tok", "If-None-Match": 'W/"overview"' },
    }));
    fireEvent.click(screen.getByRole("button", { name: "View details" }));
    await settle();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/usage?details=true", expect.anything());
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/usage?details=true", expect.objectContaining({
      headers: { Authorization: "Bearer tok", "If-None-Match": 'W/"models"' },
    }));
    const beforeClose = fetchMock.mock.calls.length;
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(beforeClose);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/usage", expect.anything());
    const beforeLeave = fetchMock.mock.calls.length;
    unmount();
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    fireEvent(window, new Event("focus"));
    expect(fetchMock).toHaveBeenCalledTimes(beforeLeave);
  });

  it("aborts a pending request when hidden and refreshes once when visible again", async () => {
    let visibility = "visible";
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility as DocumentVisibilityState,
    });
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!;
      signals.push(signal);
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<TokenUsageOverview />);
      await settle();
      fireEvent(window, new Event("focus"));
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      visibility = "hidden";
      fireEvent(document, new Event("visibilitychange"));
      await settle();
      expect(signals[0].aborted).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(10000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      visibility = "visible";
      fireEvent(document, new Event("visibilitychange"));
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      if (original) Object.defineProperty(document, "visibilityState", original);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("shows a loading skeleton before first usage response and recovers via retry toast on failure in TokenUsagePage", async () => {
    let resolveFirst!: (res: Response) => void;
    let resolveRetry!: (res: Response) => void;
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return await new Promise<Response>((resolve) => { resolveFirst = resolve; });
      if (calls === 2) return { ok: false, status: 503, json: async () => ({}) } as Response;
      return await new Promise<Response>((resolve) => { resolveRetry = resolve; });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<TokenUsagePage timeZone="UTC" />);
    expect(screen.getByRole("status", { name: "Loading token usage" })).toHaveAttribute("aria-busy", "true");
    expect(container.querySelector('[data-usage-studio-skeleton="loading"]')).toBeInTheDocument();
    expect(screen.queryByText("Usage data is unavailable.")).not.toBeInTheDocument();

    // First fetch fails -> static placeholder + persistent error toast with Retry.
    resolveFirst({ ok: false, status: 503, json: async () => ({}) } as Response);
    await settle();
    expect(container.querySelector('[data-usage-studio-skeleton="static"]')).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Usage data is unavailable.");

    // Silent 5s background poll still fails -> keeps calm static placeholder and toast without pulsing.
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-usage-studio-skeleton="static"]')).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Usage data is unavailable.");

    // Manual Retry shows loading skeleton while pending, then renders live studio on success.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[data-usage-studio-skeleton="loading"]')).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    resolveRetry(json(models));
    await settle();
    expect(screen.getByText("30-day volume")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a card skeleton while overview usage loads, surfaces dismissible retry toast on error, and recovers on poll", async () => {
    let resolveFirst!: (res: Response) => void;
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return await new Promise<Response>((resolve) => { resolveFirst = resolve; });
      return json(overview);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<TokenUsageOverview timeZone="UTC" />);
    expect(container.querySelector('[data-usage-card-skeleton="loading"]')).toBeInTheDocument();
    expect(screen.queryByText("Usage data is unavailable.")).not.toBeInTheDocument();

    resolveFirst({ ok: false, status: 503, json: async () => ({}) } as Response);
    await settle();
    expect(container.querySelector('[data-usage-card-skeleton="static"]')).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Usage data is unavailable.");

    // Dismissing the overview toast falls back to the quiet unavailable state inside the card.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Usage data is unavailable.");

    // Subsequent background poll recovers automatically.
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByRole("status")).toHaveTextContent("No token usage in the last 30 days.");
  });

  it("surfaces a retry toast when details fetch fails even if cached overview data exists", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503, json: async () => ({}) } as Response;
      return json(models);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<TokenUsagePage timeZone="UTC" initialUsage={overview} />);
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent("Could not load detailed usage breakdown.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("retains cached usage across Usage/Overview remounts without skeleton flicker and revalidates conditionally via 304", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["If-None-Match"]) {
        return { status: 304 } as Response;
      }
      return json(String(input).includes("details=true") ? models : overview);
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. Cold visit to Usage page loads details=true.
    const first = render(<TokenUsagePage timeZone="UTC" />);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("30-day volume")).toBeInTheDocument();
    first.unmount();

    // 2. Switching immediately back to Usage within 5s TTL renders cached studio with zero skeleton and zero fetches.
    const revisit = render(<TokenUsagePage timeZone="UTC" />);
    expect(revisit.container.querySelector("[data-usage-studio-skeleton]")).toBeNull();
    expect(screen.getByText("30-day volume")).toBeInTheDocument();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    revisit.unmount();

    // 3. Switching to Overview within 5s TTL reuses the cached models superset with zero card skeleton and zero fetches.
    const overviewView = render(<TokenUsageOverview timeZone="UTC" />);
    expect(overviewView.container.querySelector("[data-usage-card-skeleton]")).toBeNull();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    overviewView.unmount();

    // 4. After 5s TTL expires, revisiting Usage renders immediately without skeleton and revalidates conditionally with If-None-Match.
    await act(async () => vi.advanceTimersByTimeAsync(5_001));
    const staleRevisit = render(<TokenUsagePage timeZone="UTC" />);
    expect(staleRevisit.container.querySelector("[data-usage-studio-skeleton]")).toBeNull();
    expect(screen.getByText("30-day volume")).toBeInTheDocument();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/settings/usage?details=true", expect.objectContaining({
      headers: { Authorization: "Bearer tok", "If-None-Match": 'W/"models"' },
    }));

    // 5. Gateway reconnect (invalidateClientCaches) revalidates in background without flashing skeleton.
    await act(async () => {
      invalidateClientCaches(client);
    });
    await settle();
    expect(staleRevisit.container.querySelector("[data-usage-studio-skeleton]")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    staleRevisit.unmount();

    // 6. Changing timeZone uses a distinct scope bucket and fetches fresh data.
    const nextTz = render(<TokenUsagePage timeZone="Asia/Shanghai" />);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    nextTz.unmount();
  });

  it("renders Usage progressively from cached Overview data without flashing the full studio skeleton", async () => {
    let resolveModels!: (res: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("details=true")) {
        return new Promise<Response>((resolve) => { resolveModels = resolve; });
      }
      return Promise.resolve(json(overview));
    });
    vi.stubGlobal("fetch", fetchMock);

    const overviewView = render(<TokenUsageOverview timeZone="UTC" />);
    await settle();
    overviewView.unmount();

    const usageView = render(<TokenUsagePage timeZone="UTC" />);
    // KPI grid renders immediately from cached overview while only details=true loads.
    expect(usageView.container.querySelector("[data-usage-studio-skeleton]")).toBeNull();
    expect(screen.getByText("30-day volume")).toBeInTheDocument();

    resolveModels(json(models));
    await settle();
    expect(screen.getByText("No model breakdown available.")).toBeInTheDocument();
  });
});
