import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { LinkPreviewProvider } from "@/components/LinkPreview";
import { UserMessageText } from "@/components/UserMessageText";
import { WebLink } from "@/components/WebLink";
import { fetchLinkPreview } from "@/lib/api";
import { invalidateClientCaches } from "@/lib/client-swr-cache";
import { NanobotClient } from "@/lib/nanobot-client";
import { ClientProvider } from "@/providers/ClientProvider";

vi.mock("@/lib/api", () => ({ fetchLinkPreview: vi.fn() }));
beforeEach(() => { vi.mocked(fetchLinkPreview).mockReset(); });

it("shares a recent preview between a bare URL and a named link, preserving the message", async () => {
  const href = "https://example.org/wiki/Test_(case)?q=$term";
  const text = `参考：${href}。代码：\`https://example.org/skip\``;
  vi.mocked(fetchLinkPreview).mockResolvedValue({ title: "Public page", domain: "example.org", description: "A summary", image: null });
  render(<LinkPreviewProvider token="tok">
    <div data-testid="message"><UserMessageText text={text} cliApps={[]} mcpPresets={[]} /></div>
    <WebLink href={href + "#section"}>Read more</WebLink>
  </LinkPreviewProvider>);
  expect(screen.getByTestId("message").textContent).toBe(text);
  expect(screen.getAllByRole("link")).toHaveLength(2);
  expect(fetchLinkPreview).not.toHaveBeenCalled();
  const link = screen.getByRole("link", { name: href });
  act(() => link.focus());
  await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent("A summary"));
  fireEvent.keyDown(link, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  act(() => screen.getByRole("link", { name: "Read more" }).focus());
  await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent("Public page"));
  expect(fetchLinkPreview).toHaveBeenCalledOnce();
  expect(fetchLinkPreview).toHaveBeenCalledWith("tok", href);
});

it("links ordinary chat text but leaves URLs in inline and fenced code alone", () => {
  const text = [
    "好呀~~~ 看 https://example.org/one",
    "单个 ` 也行 https://example.org/two",
    "``示例 https://example.org/inline``",
    "~~~sh", "curl https://example.org/fenced", "~~~~",
    "https://example.org/three",
  ].join("\n");
  render(<LinkPreviewProvider token="tok"><UserMessageText text={text} cliApps={[]} mcpPresets={[]} /></LinkPreviewProvider>);
  expect(screen.getAllByRole("link").map(link => link.textContent)).toEqual([
    "https://example.org/one", "https://example.org/two", "https://example.org/three",
  ]);
});

it("keeps the original link usable when the gateway cannot preview it", async () => {
  vi.mocked(fetchLinkPreview).mockRejectedValue(new Error("Unavailable"));
  render(<LinkPreviewProvider token="tok"><WebLink href="https://example.org/">Open page</WebLink></LinkPreviewProvider>);
  const link = screen.getByRole("link");
  await act(async () => link.focus());
  expect(fetchLinkPreview).toHaveBeenCalledOnce();
  expect(link).toHaveAttribute("href", "https://example.org/");
  expect(link).toHaveFocus();
  expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
});

it("shows the host while loading and hides a broken thumbnail without dropping text", async () => {
  let resolvePreview!: (value: { title: string; domain: string; description: string; image: string | null }) => void;
  vi.mocked(fetchLinkPreview).mockImplementation(() => new Promise((resolve) => { resolvePreview = resolve; }));

  render(<LinkPreviewProvider token="tok"><WebLink href="https://example.org/docs">Docs</WebLink></LinkPreviewProvider>);
  const link = screen.getByRole("link", { name: "Docs" });
  act(() => link.focus());

  const loadingTooltip = await screen.findByRole("tooltip");
  expect(loadingTooltip).toHaveTextContent("example.org");

  await act(async () => {
    resolvePreview({
      title: "Documentation",
      domain: "example.org",
      description: "Guide and reference",
      image: "data:image/png;base64,iVBORw0KGgo=",
    });
  });

  const tooltip = await screen.findByRole("tooltip");
  const card = document.querySelector("[data-radix-popper-content-wrapper]")!;
  const img = card.querySelector("img");
  expect(img).not.toBeNull();
  fireEvent.error(img!);
  expect(card.querySelector("img")).toBeNull();
  expect(tooltip).toHaveTextContent("Documentation");
  expect(tooltip).toHaveTextContent("Guide and reference");
});

it("hydrates cached link previews synchronously on re-hover without spinner flash, preserves cache across remounts and token rotation, and clears on client invalidation", async () => {
  const client = new NanobotClient({ url: "ws://localhost:8765", reconnect: false });
  const href = "https://example.org/guide";
  const otherHref = "https://example.org/other";
  vi.mocked(fetchLinkPreview)
    .mockResolvedValueOnce({ title: "Guide Title", domain: "example.org", description: "Cached summary", image: null })
    .mockResolvedValueOnce({ title: "Other Title", domain: "example.org", description: "Other summary", image: null })
    .mockResolvedValueOnce({ title: "Fresh Title", domain: "example.org", description: "After reconnect", image: null });

  const view = render(
    <ClientProvider client={client} token="tok-1">
      <LinkPreviewProvider token="tok-1">
        <WebLink href={href}>Guide</WebLink>
        <WebLink href={otherHref}>Other</WebLink>
      </LinkPreviewProvider>
    </ClientProvider>,
  );

  // First focus fetches and caches
  const link = screen.getByRole("link", { name: "Guide" });
  act(() => link.focus());
  await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent("Guide Title"));
  expect(fetchLinkPreview).toHaveBeenCalledTimes(1);
  expect(fetchLinkPreview).toHaveBeenLastCalledWith("tok-1", href);
  fireEvent.keyDown(link, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

  // Token rotation on same client preserves cached preview and uses new token for new URLs
  view.rerender(
    <ClientProvider client={client} token="tok-2">
      <LinkPreviewProvider token="tok-2">
        <WebLink href={href}>Guide</WebLink>
        <WebLink href={otherHref}>Other</WebLink>
      </LinkPreviewProvider>
    </ClientProvider>,
  );
  act(() => screen.getByRole("link", { name: "Other" }).focus());
  await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent("Other Title"));
  expect(fetchLinkPreview).toHaveBeenLastCalledWith("tok-2", otherHref);
  view.unmount();

  // Remount on same client: re-hovering Guide hydrates synchronously with zero spinner flash and zero refetch
  const remounted = render(
    <ClientProvider client={client} token="tok-2">
      <LinkPreviewProvider token="tok-2">
        <WebLink href={href}>Guide</WebLink>
      </LinkPreviewProvider>
    </ClientProvider>,
  );
  const remountedLink = screen.getByRole("link", { name: "Guide" });
  act(() => remountedLink.focus());
  const instantTooltip = screen.getByRole("tooltip");
  expect(instantTooltip).toHaveTextContent("Guide Title");
  expect(instantTooltip.querySelector("svg.animate-spin")).toBeNull();
  expect(fetchLinkPreview).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(remountedLink, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

  // Client invalidation (onReady) clears cached previews
  act(() => invalidateClientCaches(client));
  act(() => {
    remountedLink.blur();
    remountedLink.focus();
  });
  await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent("Fresh Title"));
  expect(fetchLinkPreview).toHaveBeenCalledTimes(3);
  remounted.unmount();
});
