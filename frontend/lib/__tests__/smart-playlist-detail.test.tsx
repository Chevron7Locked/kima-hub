/**
 * One smart playlist's page: the row that is playing pauses or resumes even after a reload re-keyed the queue, a
 * row press while another smart playlist holds the queue starts this result there instead of pausing that one, and
 * a row press while the next page is loading starts the result at that row's own place in the whole result.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const playTracks = vi.fn();
const pause = vi.fn();
const resumeWithGesture = vi.fn(async () => {});
const getSmartPlaylistItems = vi.fn();
const getArtists = vi.fn(async () => ({ artists: [], total: 0, offset: 0, limit: 50 }));
const getArtist = vi.fn(async (id: string) => ({ id, name: "The Artist The Rule Names" }));
const getAlbums = vi.fn(async (_opts?: { offset?: number }) => ({ albums: [], total: 0, offset: 0, limit: 500 }));
const getAlbum = vi.fn(async (id: string) => ({ id, title: "The Album The Rule Names" }));

/** What the player and the queue hold at the moment; each test sets what its story needs. */
const state = {
    isPlaying: true,
    currentTrack: null as { id: string } | null,
    currentQueueKey: null as string | null,
    currentQueueSource: null as string | null,
};

vi.mock("@/lib/api", () => ({
    api: {
        getSmartPlaylist: async () => playlist,
        getSmartPlaylistItems: (...a: unknown[]) => getSmartPlaylistItems(...a),
        getArtists: () => getArtists(),
        getArtist: (id: string) => getArtist(id),
        getAlbums: (opts?: { offset?: number }) => getAlbums(opts),
        getAlbum: (id: string) => getAlbum(id),
        getLibraryGenres: vi.fn(async () => ({ genres: [] })),
        getCoverArtUrl: (id: string) => `/cover/${id}`,
    },
}));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), info: vi.fn() } }));
vi.mock("next/navigation", () => ({
    useParams: () => ({ id: "sp1" }),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("@/lib/audio-context", () => ({
    useAudioControls: () => ({ playTracks, addToQueue: vi.fn(), pause, resumeWithGesture }),
    useAudioPlayback: () => ({ isPlaying: state.isPlaying }),
    useCurrentMedia: () => ({ currentTrack: state.currentTrack }),
    useQueueState: () => ({ currentQueueKey: state.currentQueueKey, currentQueueSource: state.currentQueueSource }),
}));

import SmartPlaylistPage from "@/app/smart-playlists/[id]/page";
import { notify } from "@/lib/notify";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/** The playlist the page loads; a test may swap in rules of another shape. */
let playlist: typeof PLAYLIST;

const PLAYLIST = {
    id: "sp1",
    name: "late night",
    description: null,
    rules: {
        version: 1,
        root: {
            kind: "group",
            match: "all",
            children: [
                { kind: "rule", field: "title", op: "contains", value: "Song" },
                { kind: "rule", field: "artistId", op: "is", value: "a9" },
                { kind: "rule", field: "albumId", op: "is", value: "al1" },
            ],
        },
    },
    sortField: "title",
    sortDir: "asc",
    limit: null as number | null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
};

const track = (n: number) => ({
    id: `t${n}`,
    title: `Song ${n}`,
    displayTitle: null,
    duration: 200,
    album: { id: "al1", title: "Album", coverArt: null, artist: { id: "a1", name: "Band" } },
});

/** The songs the result holds; each test sets how many. */
let tracks: ReturnType<typeof track>[] = [];

/** One request's page of the result, as the items route answers it. */
function page(offset: number, limit: number) {
    return { tracks: tracks.slice(offset, offset + limit), total: tracks.length, offset, limit };
}

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

async function render() {
    await act(async () => {
        root.render(
            <QueryClientProvider client={client}>
                <SmartPlaylistPage />
            </QueryClientProvider>,
        );
    });
    // One turn for the playlist and items queries' answers to land.
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
    });
}

const press = async (song: string) => {
    const button = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="play"], button[aria-label="pause"]')].find(
        (b) => b.closest("div.grid")?.textContent?.includes(song),
    )!;
    await act(async () => {
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 20));
    });
};

/** What the row of this song's play control is named: "pause" where the row stands for the playing song. */
const rowLabel = (song: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="play"], button[aria-label="pause"]')].find(
        (b) => b.closest("div.grid")?.textContent?.includes(song),
    )!.getAttribute("aria-label");

beforeEach(() => {
    vi.clearAllMocks();
    playlist = PLAYLIST;
    tracks = [track(1), track(2), track(3)];
    state.isPlaying = true;
    state.currentTrack = null;
    state.currentQueueKey = null;
    state.currentQueueSource = null;
    getSmartPlaylistItems.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) =>
        page(opts.offset, opts.limit),
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe("SmartPlaylistPage", () => {
    it("pauses the row that is playing even after a reload re-keyed the queue", async () => {
        // The queue came back from the server: its entries have generated keys, and the source says whose it is.
        state.currentTrack = { id: "t1" };
        state.currentQueueKey = "q-reloaded-1";
        state.currentQueueSource = "smart:sp1";
        await render();

        expect(rowLabel("Song 1")).toBe("pause");
        await press("Song 1");
        expect(pause).toHaveBeenCalled();
        expect(playTracks).not.toHaveBeenCalled();
    });

    it("starts this result at the pressed row instead of pausing another smart playlist's", async () => {
        // Another smart playlist's queue names its entries by song, which would name a row of this one too.
        state.currentTrack = { id: "t1" };
        state.currentQueueKey = "t1";
        state.currentQueueSource = "smart:other";
        await render();

        expect(rowLabel("Song 1")).toBe("play");
        await press("Song 1");
        expect(pause).not.toHaveBeenCalled();
        expect(playTracks).toHaveBeenCalledTimes(1);
        expect(playTracks.mock.calls[0][1]).toBe(0);
    });

    it("starts the result at the pressed row's own place while the next page is loading", async () => {
        // 201 songs fill three pages of 100; the second page hangs while the row is pressed.
        tracks = Array.from({ length: 201 }, (_, i) => track(i));
        let releasePageTwo: () => void = () => {};
        getSmartPlaylistItems.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) => {
            if (opts.offset === 100 && opts.limit === 100) {
                await new Promise<void>((resolve) => {
                    releasePageTwo = resolve;
                });
            }
            return page(opts.offset, opts.limit);
        });
        await render();

        await act(async () => {
            container.querySelector<HTMLButtonElement>('button[aria-label="next page"]')!.click();
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await press("Song 0");

        // The row pressed is the first song of the whole result: page one's rows are still on screen.
        expect(playTracks).toHaveBeenCalledTimes(1);
        expect(playTracks.mock.calls[0][1]).toBe(0);
        expect(playTracks.mock.calls[0][0]).toHaveLength(201);
        releasePageTwo();
    });

    it("starts the pressed song even when the result moved since the page loaded", async () => {
        await render();

        // The rules re-evaluated between rendering the rows and pressing one: the result came back in another order.
        const gathered = [...tracks].reverse();
        getSmartPlaylistItems.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) => ({
            tracks: gathered.slice(opts.offset, opts.offset + opts.limit),
            total: gathered.length,
            offset: opts.offset,
            limit: opts.limit,
        }));
        await press("Song 1");

        // The row shows Song 1 at the top of the list; in the new result that song sits last, and that is where
        // playback starts.
        expect(playTracks).toHaveBeenCalledTimes(1);
        const [queue, start] = playTracks.mock.calls[0] as [{ id: string }[], number];
        expect(queue[start].id).toBe("t1");
    });

    it("starts nothing and says so when the pressed song left the result", async () => {
        await render();

        // The result re-evaluated and Song 1 is no longer part of it.
        const gathered = tracks.slice(1);
        getSmartPlaylistItems.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) => ({
            tracks: gathered.slice(opts.offset, opts.offset + opts.limit),
            total: gathered.length,
            offset: opts.offset,
            limit: opts.limit,
        }));
        await press("Song 1");

        // No other song starts in the pressed row's place.
        expect(playTracks).not.toHaveBeenCalled();
        expect(vi.mocked(notify.info)).toHaveBeenCalled();
    });

    it("says no limit when the spec keeps every match", async () => {
        await render();
        expect(container.textContent).toContain("no limit");
    });

    it("says the limit the spec sets, above the old cap", async () => {
        playlist = { ...PLAYLIST, limit: 900 };
        await render();
        expect(container.textContent).toContain("up to 900");
        expect(container.textContent).not.toContain("up to 500");
    });

    it("names the albums the rules mention one by one, without walking the whole library", async () => {
        await render();

        // The rule summary asks only for the album the rule names, never for the album picker's whole list.
        expect(getAlbums).not.toHaveBeenCalled();
        expect(getAlbum).toHaveBeenCalledWith("al1");
        expect(container.textContent).toContain("The Album The Rule Names");
    });

    it("names the artists the rules mention one by one, without the artist list", async () => {
        await render();

        // The rule summary asks only for the artist the rule names, never for the picker's first page of artists.
        expect(getArtists).not.toHaveBeenCalled();
        expect(getArtist).toHaveBeenCalledWith("a9");
        expect(container.textContent).toContain("The Artist The Rule Names");
    });

    it("resolves only a few named albums, however many the rules name", async () => {
        playlist = {
            ...PLAYLIST,
            rules: {
                version: 1,
                root: {
                    kind: "group",
                    match: "all",
                    children: Array.from({ length: 25 }, (_, i) => ({
                        kind: "rule",
                        field: "albumId",
                        op: "is",
                        value: `al${i}`,
                    })),
                },
            },
        };
        await render();

        // Only the first few albums are asked for; the rest keep their raw ids in the summary, so one page visit
        // never fires a lookup per named album.
        expect(getAlbum).toHaveBeenCalledTimes(20);
        expect(getAlbum).not.toHaveBeenCalledWith("al20");
        expect(container.textContent).toContain("The Album The Rule Names");
        expect(container.textContent).toContain("al20");
    });

    it("shows the raw id when an album's name cannot be fetched", async () => {
        getAlbum.mockRejectedValueOnce(new Error("404"));
        await render();

        expect(container.textContent).toContain("al1");
        expect(container.textContent).not.toContain("The Album The Rule Names");
    });
});
