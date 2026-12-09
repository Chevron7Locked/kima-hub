// The browse page reads through the query cache: the featured list is the one Home shares, a search or a genre is
// asked once per term, and leaving a search or a genre brings the list back without asking again.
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

const preview = (id: string, title: string) => ({
    id, source: "deezer", type: "playlist", title, description: null, creator: "deezer", imageUrl: null, trackCount: 5,
    url: `https://www.deezer.com/playlist/${id}`,
});
const get = vi.fn(async (path: string) => {
    if (path === "/browse/all") {
        return { playlists: [preview("f1", "featured one")], genres: [{ id: 7, name: "jazz", imageUrl: null }] };
    }
    if (path.startsWith("/browse/playlists/search")) return { playlists: [preview("s1", "searched one")] };
    if (path.startsWith("/browse/genres/7/playlists")) return { playlists: [preview("g1", "genre one")] };
    throw new Error(`unexpected ${path}`);
});
vi.mock("@/lib/api", async (real) => ({
    ...(await real<object>()),
    api: { get: (path: string) => get(path), post: vi.fn() },
}));

import BrowsePlaylistsPage from "@/app/browse/playlists/page";

const dom = mountHost();
const text = () => dom.host.textContent ?? "";
const button = (label: string) =>
    Array.from(dom.host.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
let client: QueryClient;

async function open() {
    await act(async () => dom.root.render(<QueryClientProvider client={client}><BrowsePlaylistsPage /></QueryClientProvider>));
    await settle();
}
async function search(term: string) {
    const input = dom.host.querySelector<HTMLInputElement>('input[aria-label="search playlists"]')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, term);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { dom.host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
}

beforeEach(() => {
    get.mockClear();
    notifyError.mockClear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

it("shows the featured list Home already holds, without asking again", async () => {
    client.setQueryData(["browse", "all"], { playlists: [preview("f1", "featured one")], genres: [] });
    await open();
    expect(text()).toContain("featured one");
    expect(get).not.toHaveBeenCalled();
});

it("asks for a search once, and clearing it brings the featured list back without a request", async () => {
    await open();
    await search("jazz");
    expect(text()).toContain("searched one");
    expect(get).toHaveBeenCalledWith("/browse/playlists/search?q=jazz&limit=100");

    get.mockClear();
    await act(async () => dom.host.querySelector<HTMLButtonElement>('[aria-label="clear search"]')!.click());
    expect(text()).toContain("featured one");
    expect(get).not.toHaveBeenCalled();
});

it("opens a genre's playlists, and Genres brings the genre list back", async () => {
    await open();
    await act(async () => button("Genres")!.click());
    await act(async () => dom.host.querySelector<HTMLElement>("[class*='aspect-square']")!.click());
    await settle();
    expect(get).toHaveBeenCalledWith("/browse/genres/7/playlists?limit=50");
    expect(text()).toContain("genre one");

    await act(async () => button("Genres")!.click());
    expect(text()).toContain("Browse by Genre");
});

it("says so in the tray and on the page when a search fails, and asks again from 'try again'", async () => {
    await open();
    get.mockRejectedValueOnce(new Error("down"));
    await search("fail");
    expect(notifyError).toHaveBeenCalledWith("failed to search playlists");
    expect(text()).toContain("Couldn't search playlists");

    await act(async () => button("Try again")!.click());
    await settle();
    expect(text()).toContain("searched one");
});
