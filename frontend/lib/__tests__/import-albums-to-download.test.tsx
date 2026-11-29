// The import page's counts: "albums to download" counts the albums it lists (one with no MusicBrainz id still
// downloads, through Soulseek); editions of one album are asked for once, and the progress shows the server's count;
// one of anything reads singular; an import the server failed at once shows why on the control that started it.
import { beforeEach, describe, expect, it, vi } from "vitest";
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
    useSearchParams: () => new URLSearchParams("url=https://www.deezer.com/playlist/1"),
}));
const notifyError = vi.fn();
vi.mock("@/lib/notify", () => ({ notify: { error: (...a: unknown[]) => notifyError(...a), info: vi.fn() } }));
vi.mock("@/hooks/useQueries", () => ({ usePublicConfig: () => ({ canAcquire: true, settled: true }) }));

const album = (name: string, albumMbid: string | null) => ({
    spotifyAlbumId: `sp-${name}`, albumName: name, artistName: "Someone", artistMbid: null, albumMbid,
    coverUrl: null, trackCount: 1, tracksNeeded: [],
});
let albums: ReturnType<typeof album>[] = [];
let songs = { total: 3, inLibrary: 0 };

vi.mock("@/lib/api", async (real) => ({
    ...(await real<object>()),
    api: {
        get: vi.fn(async (path: string) => {
            if (path === "/spotify/imports") return [];
            if (path.endsWith("/status")) return new Promise(() => {});
            return {
                status: "completed",
                preview: {
                    playlist: { id: "p", name: "mix", description: null, owner: "o", imageUrl: null, trackCount: songs.total },
                    matchedTracks: [],
                    albumsToDownload: albums,
                    summary: { total: songs.total, inLibrary: songs.inLibrary, downloadable: albums.length, notFound: 0 },
                },
            };
        }),
        post: (...args: unknown[]) => post(...args),
    },
}));
const startedReply = { jobId: "job-1", status: "pending", message: "Import started", albumsTotal: 5, tracksDownloadable: 5 };
// Every post answers this, the preview's too; a test wanting another start reply sets it after `previewWith`.
let postReply = startedReply;
const post = vi.fn(async (..._args: unknown[]) => postReply);

import ImportPlaylistPage from "@/app/import/playlist/page";

const dom = mountHost();
const buttons = () => Array.from(dom.host.querySelectorAll("button"));
const header = () => buttons().find((b) => /album(s)? to download/.test(b.textContent ?? ""));

async function previewWith(list: ReturnType<typeof album>[], counts = { total: 3, inLibrary: 0 }) {
    albums = list;
    songs = counts;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
        dom.root.render(<QueryClientProvider client={client}><ImportPlaylistPage /></QueryClientProvider>);
    });
    await act(async () => buttons().find((b) => b.textContent?.includes("Preview First"))!.click());
    await vi.waitFor(() => expect(dom.host.textContent).toContain("mix"));
}

beforeEach(() => {
    postReply = startedReply;
    post.mockClear();
    notifyError.mockClear();
});

describe("albums to download", () => {
    it("counts every album it lists, with or without a MusicBrainz id", async () => {
        await previewWith([album("Known", "mbid-1"), album("Unknown Album", null), album("No Id", null)]);
        expect(header()?.textContent).toContain("3 albums to download");
        await act(async () => header()!.click());
        const region = document.getElementById(header()!.getAttribute("aria-controls")!)!;
        expect(region.querySelectorAll('input[type="checkbox"]').length).toBe(3);
    });

    it("shows albums none of which has a MusicBrainz id", async () => {
        await previewWith([album("No Id", null)]);
        expect(header()?.textContent).toContain("1 album to download");
    });

    it("reads singular for one song or album", async () => {
        await previewWith([album("One", "mbid-1")], { total: 1, inLibrary: 1 });
        expect(dom.host.textContent).toMatch(/o · 1 song(?!s)/);
        expect(dom.host.textContent).toContain("1 song in your library");
        expect(dom.host.textContent).toMatch(/Import 1 song \+ Download 1 album(?!s)/);
        await act(async () => header()!.click());
        expect(dom.host.textContent).toMatch(/Someone · 1 song(?!s)/);
    });

    it("asks for editions of one album once and shows the server's count", async () => {
        await previewWith([album("Deluxe", "mbid-1"), album("Standard", "mbid-1"), album("Other", "mbid-2")]);
        expect(header()?.textContent).toContain("3 albums to download");
        const start = buttons().find((b) => b.textContent?.includes("Download 2 albums"));
        expect(start).toBeDefined();
        await act(async () => start!.click());
        expect(post).toHaveBeenCalledWith("/spotify/import", expect.objectContaining({ albumMbidsToDownload: ["mbid-1", "mbid-2"] }));
        expect(dom.host.textContent).toContain("Waiting for 5 downloads to complete");
    });

    it("shows why on the preview when the server fails the import at once, leaving the tray to the server", async () => {
        const reason = "The import could not be started because it could not be queued. Try again.";
        await previewWith([album("One", "mbid-1")]);
        postReply = { ...startedReply, status: "failed", message: reason, albumsTotal: 1, tracksDownloadable: 1 };
        const start = () => buttons().find((b) => b.textContent?.includes("Download 1 album"));
        await act(async () => start()!.click());
        expect(notifyError).not.toHaveBeenCalled();
        expect(dom.host.querySelector('[role="alert"]')?.textContent).toBe(reason);
        expect(dom.host.textContent).not.toContain("Waiting for");
        expect(start()).toBeDefined();
    });
});

describe("import now", () => {
    it("shows why under the button when the server fails the import at once, leaving the tray to the server", async () => {
        const reason = "The import could not be started because it could not be queued. Try again.";
        postReply = { ...startedReply, status: "failed", message: reason };
        await act(async () => {
            dom.root.render(<QueryClientProvider client={new QueryClient()}><ImportPlaylistPage /></QueryClientProvider>);
        });
        const start = () => buttons().find((b) => b.textContent?.includes("Import Now"));
        await act(async () => start()!.click());

        expect(post).toHaveBeenCalledWith("/spotify/import/quick", { url: "https://www.deezer.com/playlist/1" });
        expect(notifyError).not.toHaveBeenCalled();
        expect(dom.host.querySelector('[role="alert"]')?.textContent).toBe(reason);
        expect(start()).toBeDefined();

        // A preview of the same link afterwards does not carry the old reason onto its own start button.
        await act(async () => buttons().find((b) => b.textContent?.includes("Preview First"))!.click());
        await vi.waitFor(() => expect(dom.host.textContent).toContain("mix"));
        expect(dom.host.querySelector('[role="alert"]')).toBeNull();
    });
});
