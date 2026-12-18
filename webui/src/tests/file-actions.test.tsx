import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileActions, FileActionsProvider } from "@/components/FileActions";
import { FilePreviewAvailabilityProvider } from "@/components/FilePreviewAvailabilityContext";
import { FileReferenceChip } from "@/components/FileReferenceChip";
import MarkdownTextRenderer from "@/components/MarkdownTextRenderer";
import { useThreadFileAvailability, useThreadFiles } from "@/components/thread/useThreadFiles";
import { ToastProvider } from "@/components/ui/toast";
import * as api from "@/lib/api";
import { copyTextToClipboard } from "@/lib/clipboard";
import { invalidateClientCaches } from "@/lib/client-swr-cache";
import { NanobotClient } from "@/lib/nanobot-client";
import type { FilePreviewPayload, FileReferenceMetadata } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: vi.fn() }));
const details = { path: "/workspace/notes.md", relative_path: "notes.md" };

function resetScenario() {
  cleanup();
  vi.mocked(copyTextToClipboard).mockReset().mockResolvedValue(true);
}

describe("File actions", () => {
  beforeEach(() => vi.mocked(copyTextToClipboard).mockReset().mockResolvedValue(true));
  afterEach(() => cleanup());

  it("resolves metadata lazily, copies paths, supports keyboard/context triggers, and handles external files", async () => {
    const user = userEvent.setup();
    const resolveMetadata = vi.fn().mockResolvedValue(details);
    render(<FileActionsProvider value={{ resolveMetadata }}>
      <FileReferenceChip path="notes.md:12" onOpen={vi.fn()} />
    </FileActionsProvider>);
    expect(resolveMetadata).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /File actions/ })).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md:12" }), { clientX: 100, clientY: 200 });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).not.toHaveAttribute("data-disabled"));
    expect(resolveMetadata).toHaveBeenCalledWith("notes.md:12");
    expect(screen.queryByRole("menuitem", { name: "Preview" })).not.toBeInTheDocument();
    expect(screen.queryByText("Paths refer to the gateway machine.")).not.toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenLastCalledWith(details.path);
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "notes.md:12" })).toHaveFocus();
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md:12" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy relative path" })).not.toHaveAttribute("data-disabled"));
    await user.click(screen.getByRole("menuitem", { name: "Copy relative path" }));
    expect(copyTextToClipboard).toHaveBeenLastCalledWith("notes.md");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "notes.md:12" })).toHaveFocus();

    resetScenario();
    const onOpen = vi.fn();
    render(<FileReferenceChip path="src/app.ts" onOpen={onOpen} />);
    const reference = screen.getByRole("button", { name: "src/app.ts" });
    await user.click(reference);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("src/app.ts");
    fireEvent.contextMenu(reference);
    expect(await screen.findByRole("menuitem", { name: "Copy reference" })).toBeVisible();
    await user.keyboard("{Escape}");
    fireEvent.keyDown(reference, { key: "F10", shiftKey: true });
    expect(await screen.findByRole("menuitem", { name: "Copy reference" })).toBeVisible();
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    fireEvent.keyDown(reference, { key: "ContextMenu" });
    expect(await screen.findByRole("menuitem", { name: "Copy reference" })).toBeVisible();
    expect(onOpen).toHaveBeenCalledTimes(1);

    resetScenario();
    render(<FileActions path="/media/image.png" metadata={{ path: "/media/image.png", relative_path: null }}><button>image.png</button></FileActions>);
    fireEvent.contextMenu(screen.getByRole("button", { name: "image.png" }));
    expect(screen.getByRole("menuitem", { name: "Copy relative path" })).toHaveAttribute("data-disabled");
    expect(screen.queryByRole("menuitem", { name: "Preview" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("/media/image.png");
  });

  it("degrades to original reference on resolution or legacy errors and coalesces accessible copy toasts", async () => {
    const user = userEvent.setup();
    vi.mocked(copyTextToClipboard).mockResolvedValue(false);
    render(<FileActionsProvider value={{ resolveMetadata: vi.fn().mockRejectedValue(new Error("404")) }}>
      <FileReferenceChip path="missing.txt" onOpen={vi.fn()} />
    </FileActionsProvider>);
    fireEvent.contextMenu(screen.getByRole("button", { name: "missing.txt" }));
    expect(await screen.findByText(/Could not resolve this file/)).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).toHaveAttribute("data-disabled");
    await user.click(screen.getByRole("menuitem", { name: "Copy reference" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("missing.txt");
    expect(await screen.findByText("Could not copy. Please try again.")).toBeVisible();

    resetScenario();
    render(<ToastProvider><FileActions path="notes.md" metadata={details}><button>notes.md</button></FileActions></ToastProvider>);
    const reference = screen.getByRole("button", { name: "notes.md" });
    for (let i = 0; i < 2; i++) {
      fireEvent.contextMenu(reference);
      await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByRole("status")).toHaveTextContent("Copied");
    }
    vi.mocked(copyTextToClipboard).mockResolvedValueOnce(false);
    fireEvent.contextMenu(reference);
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not copy. Please try again.");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(reference).toHaveFocus();

    resetScenario();
    render(<FileActionsProvider value={{ resolveMetadata: vi.fn().mockResolvedValue({ path: "/workspace/notes.md", content: "old preview response" }) }}>
      <FileReferenceChip path="notes.md" onOpen={vi.fn()} />
    </FileActionsProvider>);
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md" }));
    expect(await screen.findByText(/Could not resolve this file/)).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).toHaveAttribute("data-disabled");
    await user.click(screen.getByRole("menuitem", { name: "Copy reference" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("notes.md");
  });

  it("ignores stale metadata and late clipboard results across session, menu reopen, and reference changes", async () => {
    const user = userEvent.setup();
    let resolveOld!: (value: FileReferenceMetadata) => void;
    const previous = { resolveMetadata: () => new Promise<FileReferenceMetadata>((resolve) => { resolveOld = resolve; }) };
    const current = { resolveMetadata: vi.fn().mockResolvedValue({ path: "/new/notes.md", relative_path: "notes.md" }) };
    const sessionView = (value: typeof current | typeof previous) => <FileActionsProvider value={value}><FileReferenceChip path="notes.md" onOpen={vi.fn()} /></FileActionsProvider>;
    const { rerender: rerenderSession } = render(sessionView(previous));
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md" }));
    rerenderSession(sessionView(current));
    await waitFor(() => expect(current.resolveMetadata).toHaveBeenCalled());
    await act(async () => resolveOld(details));
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("/new/notes.md");

    for (const result of [true, false]) {
      resetScenario();
      let finish!: (value: boolean) => void;
      vi.mocked(copyTextToClipboard).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      render(<FileActions path="notes.md" metadata={details}><button>notes.md</button></FileActions>);
      const reference = screen.getByRole("button", { name: "notes.md" });
      fireEvent.contextMenu(reference);
      await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
      await user.keyboard("{Escape}");
      fireEvent.contextMenu(reference);
      await act(async () => finish(result));
      expect(screen.getByRole("menu"), `late result=${result}`).toBeVisible();
      expect(screen.queryByRole("status"), `late result=${result}`).not.toBeInTheDocument();
      await user.click(screen.getByRole("menuitem", { name: "Copy relative path" }));
      expect(copyTextToClipboard).toHaveBeenLastCalledWith("notes.md");
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    }

    resetScenario();
    let finishRef!: (value: boolean) => void;
    vi.mocked(copyTextToClipboard).mockImplementationOnce(() => new Promise((resolve) => { finishRef = resolve; }));
    const refView = (path: string, metadata: FileReferenceMetadata) => <FileActions path={path} metadata={metadata}><button>{path}</button></FileActions>;
    const { rerender: rerenderRef } = render(refView("notes.md", details));
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    rerenderRef(refView("other.md", { path: "/workspace/other.md", relative_path: "other.md" }));
    await act(async () => finishRef(true));
    expect(screen.getByRole("menu")).toBeVisible();
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenLastCalledWith("/workspace/other.md");
  });

  it("caches file availability, preview quick-look, and context-menu metadata per client across switches and invalidates cleanly", async () => {
    const client = new NanobotClient({ url: "ws://localhost:8765", reconnect: false });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ClientProvider client={client} token="tok">{children}</ClientProvider>
    );

    const probeSpy = vi.spyOn(api, "fetchFilePreviewAvailability")
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const metaSpy = vi.spyOn(api, "fetchFileReferenceMetadata")
      .mockResolvedValueOnce({ path: "/repo/shot.png", relative_path: "shot.png" })
      .mockResolvedValueOnce({ path: "/repo/shot-v2.png", relative_path: "shot-v2.png" });
    const imagePayload: FilePreviewPayload = {
      kind: "image",
      path: "/repo/shot.png",
      display_path: "shot.png",
      project_path: "/repo",
      size: 16,
      mime_type: "image/png",
      data_url: "data:image/png;base64,AAAA",
    };
    const previewSpy = vi.spyOn(api, "fetchFilePreview").mockResolvedValue(imagePayload);

    try {
      // 6a: Availability survives A -> B -> A and hydrates synchronously via peek without muted flash
      const avail = renderHook(
        ({ sessionKey, count }: { sessionKey: string; count: number }) =>
          useThreadFileAvailability({ previewSessionKey: sessionKey, chatId: sessionKey.slice(10), temporary: false }, count),
        { wrapper, initialProps: { sessionKey: "websocket:a", count: 1 } },
      );
      expect(await avail.result.current("src/app.ts")).toBe(true);
      expect(probeSpy).toHaveBeenCalledTimes(1);

      // Switch A -> B -> A
      avail.rerender({ sessionKey: "websocket:b", count: 1 });
      avail.rerender({ sessionKey: "websocket:a", count: 1 });
      expect(avail.result.current.peek?.("src/app.ts")).toBe(true);
      const md = render(
        <FilePreviewAvailabilityProvider resolve={avail.result.current}>
          <MarkdownTextRenderer onOpenFilePreview={vi.fn()}>{"`src/app.ts`"}</MarkdownTextRenderer>
        </FilePreviewAvailabilityProvider>,
      );
      // Available synchronously on render 0 (role="button") and zero extra probe
      expect(screen.getByRole("button", { name: "src/app.ts" })).toBeInTheDocument();
      expect(probeSpy).toHaveBeenCalledTimes(1);
      md.unmount();

      // Unavailable file re-probes when messageCount increases
      expect(await avail.result.current("new-file.ts")).toBe(false);
      expect(probeSpy).toHaveBeenCalledTimes(2);
      avail.rerender({ sessionKey: "websocket:a", count: 2 });
      expect(avail.result.current.peek?.("new-file.ts")).toBeUndefined();
      expect(await avail.result.current("new-file.ts")).toBe(true);
      expect(probeSpy).toHaveBeenCalledTimes(3);

      // 6b + 6c: useThreadFiles caches previews + metadata across switches and hydrates FileActions/QuickLook synchronously
      const files = renderHook(
        ({ sessionKey }: { sessionKey: string }) =>
          useThreadFiles({ previewSessionKey: sessionKey, chatId: sessionKey.slice(10), temporary: false }),
        { wrapper, initialProps: { sessionKey: "websocket:a" } },
      );
      await files.result.current.filePreviews.load("shot.png");
      expect(previewSpy).toHaveBeenCalledTimes(1);

      // Switch A -> B -> A: preview stays cached
      files.rerender({ sessionKey: "websocket:b" });
      files.rerender({ sessionKey: "websocket:a" });
      expect(files.result.current.fileActions.peekPreview?.("shot.png")).toBe(imagePayload);

      // Context menu metadata: first open fetches, second open is synchronous with zero Loading flash or refetch
      const chipView = render(
        <FileActionsProvider value={files.result.current.fileActions}>
          <FileReferenceChip path="shot.png" onOpen={vi.fn()} />
        </FileActionsProvider>,
      );
      fireEvent.contextMenu(screen.getByRole("button", { name: "shot.png" }));
      await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).not.toHaveAttribute("data-disabled"));
      expect(metaSpy).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

      // Reopen context menu: enabled synchronously on render 0, zero Loading status, zero refetch
      fireEvent.contextMenu(screen.getByRole("button", { name: "shot.png" }));
      expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).not.toHaveAttribute("data-disabled");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(metaSpy).toHaveBeenCalledTimes(1);

      // Client invalidation (onReady) clears availability/previews and marks metadata stale for revalidation
      act(() => invalidateClientCaches(client));
      expect(avail.result.current.peek?.("src/app.ts")).toBeUndefined();
      expect(files.result.current.fileActions.peekPreview?.("shot.png")).toBeUndefined();
      await files.result.current.fileActions.resolveMetadata("shot.png");
      expect(metaSpy).toHaveBeenCalledTimes(2);
      chipView.unmount();
    } finally {
      probeSpy.mockRestore();
      metaSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });
});
