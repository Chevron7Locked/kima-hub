// The playlists page's three starter panels (create, import a link, import an m3u file): a failed try shows its
// message and lets the person try again; a good try closes the panel or shows the result. The real page; the server,
// the player and the router are stand-ins.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const push = vi.fn();
vi.mock("next/link", () => ({
    default: ({ children, href, ...rest }: { children?: React.ReactNode; href: string; [k: string]: unknown }) =>
        React.createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ push, replace: vi.fn(), back: vi.fn() }),
    usePathname: () => "/playlists",
}));
vi.mock("@/lib/audio-context", () => ({ useAudioControls: () => ({ playTracks: vi.fn() }) }));

const createPlaylist = vi.fn();
const post = vi.fn();
const importM3U = vi.fn();
vi.mock("@/lib/api", async (real) => ({
    ...(await real<object>()),
    api: {
        getPlaylists: async () => [],
        createPlaylist: (...args: unknown[]) => createPlaylist(...args),
        post: (...args: unknown[]) => post(...args),
        importM3U: (...args: unknown[]) => importM3U(...args),
    },
}));

import PlaylistsPage from "@/app/playlists/page";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
});

async function openPage() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(<QueryClientProvider client={client}><PlaylistsPage /></QueryClientProvider>));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
}

async function openPanel(title: string) {
    const row = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(title))!;
    await act(async () => row.click());
}

// React tracks the value itself, so a typed value goes in through the native setter.
async function type(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

const submit = (form: HTMLFormElement) => act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

describe("the playlists page's starter panels", () => {
    it("create: a refused create shows the reason and can be tried again", async () => {
        createPlaylist.mockRejectedValueOnce(new Error("name taken"));
        await openPage();
        await openPanel("create your first playlist");

        const input = container.querySelector<HTMLInputElement>('input[placeholder="playlist name..."]')!;
        await type(input, "Road trip");
        await submit(input.form!);

        expect(container.textContent).toContain("name taken");
        expect(input.disabled, "the field stays shut after a failure").toBe(false);

        createPlaylist.mockResolvedValueOnce({ id: "p-9" });
        await submit(input.form!);

        expect(createPlaylist).toHaveBeenCalledTimes(2);
        expect(push).toHaveBeenCalledWith(expect.stringContaining("p-9"));
    });

    it("create: the visibility button is a pressed toggle that starts private and makes the playlist public", async () => {
        createPlaylist.mockResolvedValueOnce({ id: "p-1" });
        await openPage();
        await openPanel("create your first playlist");

        const input = container.querySelector<HTMLInputElement>('input[placeholder="playlist name..."]')!;
        const toggle = () => Array.from(input.form!.querySelectorAll("button")).find((b) => /^(private|public)$/.test(b.textContent!))!;
        expect(toggle().textContent).toBe("private");
        expect(toggle().getAttribute("aria-pressed")).toBe("false");
        expect(toggle().getAttribute("type")).toBe("button");

        await act(async () => toggle().click());
        expect(toggle().textContent).toBe("public");
        expect(toggle().getAttribute("aria-pressed")).toBe("true");

        await type(input, "Road trip");
        await submit(input.form!);
        expect(createPlaylist).toHaveBeenCalledWith("Road trip", true, expect.any(String));
    });

    it("import link: a refused link shows the reason; a good one sends the link and closes the panel", async () => {
        post.mockRejectedValueOnce(new Error("not a playlist link"));
        await openPage();
        await openPanel("import from spotify or deezer");

        const input = container.querySelector<HTMLInputElement>('input[placeholder^="paste a playlist url"]')!;
        await type(input, "https://example.com/p/1");
        await submit(input.form!);

        expect(container.textContent).toContain("not a playlist link");
        expect(input.disabled).toBe(false);

        post.mockResolvedValueOnce({ jobId: "j-1" });
        await submit(input.form!);

        expect(post).toHaveBeenLastCalledWith("/spotify/import/quick", { url: "https://example.com/p/1" });
        expect(container.querySelector('input[placeholder^="paste a playlist url"]'), "the panel closed").toBeNull();
    });

    it("import link: an import the server fails at once shows why and leaves the panel open", async () => {
        const reason = "The import could not be started because it could not be queued. Try again.";
        post.mockResolvedValueOnce({ jobId: "j-1", status: "failed", message: reason });
        await openPage();
        await openPanel("import from spotify or deezer");

        const input = container.querySelector<HTMLInputElement>('input[placeholder^="paste a playlist url"]')!;
        await type(input, "https://example.com/p/1");
        await submit(input.form!);

        expect(container.textContent).toContain(reason);
        expect(container.querySelector('input[placeholder^="paste a playlist url"]'), "the panel stayed").not.toBeNull();
    });

    it("import file: a refused file shows the reason; a good one shows how many songs matched", async () => {
        importM3U.mockRejectedValueOnce(new Error("not an m3u file"));
        await openPage();
        await openPanel("import from m3u file");

        const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
        const file = new File(["#EXTM3U"], "road.m3u");
        Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
        await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

        const name = container.querySelector<HTMLInputElement>('input[type="text"]')!;
        expect(name.value).toBe("road");
        await submit(name.form!);

        expect(container.textContent).toContain("not an m3u file");

        importM3U.mockResolvedValueOnce({ playlistId: "p-3", matched: 4, total: 5 });
        await submit(name.form!);

        expect(container.textContent).toContain("4 of 5 tracks matched");
    });
});
