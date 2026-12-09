// The browse page's paste box: an import the server fails at once shows why in the box, which stays open, and leaves
// the tray to the server.
import { beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "@/lib/__tests__/helpers/dom";

vi.mock("next/link", () => ({
    default: ({ children, href }: { children?: React.ReactNode; href: string }) =>
        React.createElement("a", { href }, children),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
    usePathname: () => "/browse/playlists",
}));
const notifyError = vi.fn();
vi.mock("@/lib/notify", () => ({ notify: { error: (...a: unknown[]) => notifyError(...a), info: vi.fn() } }));

const reason = "The import could not be started because it could not be queued. Try again.";
const link = "https://www.deezer.com/playlist/1";
const post = vi.fn(async (path: string, _body?: unknown) =>
    path === "/browse/playlists/parse" ? { url: link } : { jobId: "j-1", status: "failed", message: reason });
vi.mock("@/lib/api", async (real) => ({
    ...(await real<object>()),
    api: {
        get: vi.fn(async () => ({ playlists: [], genres: [] })),
        post: (path: string, body?: unknown) => post(path, body),
    },
}));

import BrowsePlaylistsPage from "@/app/browse/playlists/page";

const dom = mountHost();
const urlBox = () => document.querySelector<HTMLInputElement>('input[placeholder^="paste a playlist url"]');
const button = (text: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes(text));

beforeEach(() => {
    post.mockClear();
    notifyError.mockClear();
});

it("shows why in the paste box when the server fails the import at once, and keeps the box open", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => dom.root.render(<QueryClientProvider client={client}><BrowsePlaylistsPage /></QueryClientProvider>));
    await vi.waitFor(() => expect(button("Import URL")).toBeDefined());
    await act(async () => button("Import URL")!.click());

    const input = urlBox()!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, link);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Continue")!.click());

    expect(post).toHaveBeenLastCalledWith("/spotify/import/quick", { url: link });
    expect(notifyError).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(reason);
    expect(urlBox(), "the box stayed open").not.toBeNull();
});
