/**
 * The lists that show a song, a preview or an unavailable album as a row, rendered as a person meets them: what the
 * row says, what pressing its play button does, and what a row that cannot play looks like to the eye and to a
 * screen reader. The audio providers and the page's data are stood in for.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

const audio = {
    isPlaying: false,
    currentTrack: null as { id: string } | null,
    pause: vi.fn(),
    resumeWithGesture: vi.fn(async () => undefined),
    playTracks: vi.fn(),
};
const preview = { previewId: null as string | null, playing: false, toggle: vi.fn(), stop: vi.fn() };

vi.mock("@/lib/audio-state-context", () => ({
    useCurrentMedia: () => ({ currentTrack: audio.currentTrack }),
    useVolumeState: () => ({ isMuted: false }),
}));
vi.mock("@/lib/audio-playback-context", () => ({ useAudioPlayback: () => ({ isPlaying: audio.isPlaying }) }));
vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({
        pause: audio.pause,
        resumeWithGesture: audio.resumeWithGesture,
        playTracks: audio.playTracks,
        toggleMute: vi.fn(),
    }),
}));
vi.mock("@/hooks/usePreview", () => ({ usePreview: () => preview }));
vi.mock("@/lib/api", () => ({
    api: {
        getCoverArtUrl: (id: string) => `/cover/${id}`,
        getTrackPreviewStreamUrl: (artist: string, title: string) => `/preview/${artist}/${title}`,
        get: vi.fn(async () => ({
            id: "pl",
            title: "A playlist",
            description: null,
            creator: "Someone",
            imageUrl: null,
            trackCount: 2,
            isPublic: true,
            source: "deezer",
            url: "https://deezer.example/pl",
            tracks: [
                {
                    deezerId: "d1",
                    title: "Has Preview",
                    artist: "Artist One",
                    artistId: "a1",
                    album: "Album One",
                    albumId: "al1",
                    durationMs: 185000,
                    previewUrl: "https://p/1",
                    coverUrl: null,
                },
                {
                    deezerId: "d2",
                    title: "No Preview",
                    artist: "Artist Two",
                    artistId: "a2",
                    album: "Album Two",
                    albumId: "al2",
                    durationMs: 61000,
                    previewUrl: null,
                    coverUrl: null,
                },
            ],
        })),
    },
}));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "pl" }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
    default: ({ children, href }: { children?: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

import { LibraryTracksList } from "@/features/search/components/LibraryTracksList";
import { UnavailableAlbums } from "@/features/discover/components/UnavailableAlbums";
import DeezerPlaylistDetailPage from "@/app/browse/playlists/[id]/page";

const dom = mountHost();

beforeEach(() => {
    audio.isPlaying = false;
    audio.currentTrack = null;
    audio.pause.mockClear();
    audio.resumeWithGesture.mockClear();
    audio.playTracks.mockClear();
    preview.previewId = null;
    preview.playing = false;
    preview.toggle.mockClear();
    preview.stop.mockClear();
});

const text = () => dom.host.textContent ?? "";
const button = (label: string | RegExp) =>
    [...dom.host.querySelectorAll<HTMLButtonElement>("button")].find((b) => {
        const name = b.getAttribute("aria-label") ?? "";
        return typeof label === "string" ? name === label : label.test(name);
    });
const press = (b: HTMLButtonElement | undefined) => act(async () => b!.click());

describe("the search page's library songs", () => {
    const song = (id: string, title: string, artist: string, albumTitle: string, duration: number) => ({
        id,
        title,
        duration,
        album: { id: `al-${id}`, title: albumTitle, coverUrl: null, artist: { id: `ar-${id}`, name: artist } },
    });
    const songs = [song("a", "First Song", "Artist A", "Album A", 185), song("b", "Second Song", "Artist B", "Album B", 61)];
    const mount = (limit?: number) =>
        act(() => dom.root.render(<LibraryTracksList tracks={songs as never} limit={limit} />));

    it("shows each song's title, artist, album and length", () => {
        mount();
        for (const shown of ["First Song", "Artist A", "Album A", "3:05", "Second Song", "Artist B", "Album B", "1:01"]) {
            expect(text()).toContain(shown);
        }
    });

    it("keeps the artist and the album as links to their pages", () => {
        mount();
        const links = [...dom.host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
        expect(links).toContainEqual(["Artist A", expect.stringContaining("ar-a")]);
        expect(links).toContainEqual(["Album A", expect.stringContaining("al-a")]);
    });

    it("starts the whole list from the pressed song", async () => {
        mount();
        await press(button("play Second Song"));
        expect(audio.playTracks).toHaveBeenCalledTimes(1);
        const [queued, from] = audio.playTracks.mock.calls[0] as unknown as [{ id: string }[], number];
        expect(queued.map((t) => t.id)).toEqual(["a", "b"]);
        expect(from).toBe(1);
    });

    it("shows only the rows it is limited to, and still queues every song", async () => {
        mount(1);
        expect(text()).toContain("First Song");
        expect(text()).not.toContain("Second Song");
        await press(button("play First Song"));
        expect((audio.playTracks.mock.calls[0] as unknown as [unknown[]])[0]).toHaveLength(2);
    });

    it("offers a pause on the song that sounds, and does not restart the list", async () => {
        audio.currentTrack = { id: "b" };
        audio.isPlaying = true;
        mount();
        await press(button("pause Second Song"));
        expect(audio.pause).toHaveBeenCalledTimes(1);
        expect(audio.playTracks).not.toHaveBeenCalled();
    });
});

describe("the Discover list of unavailable albums", () => {
    const album = (id: string, over: Record<string, unknown> = {}) => ({
        id,
        title: `Song ${id}`,
        artist: `Artist ${id}`,
        album: `Album ${id}`,
        albumId: id,
        similarity: 0.9,
        tier: "high",
        previewUrl: "https://p",
        deezerTrackId: null,
        deezerAlbumId: null,
        available: false,
        attemptNumber: 0,
        ...over,
    });
    const onTogglePreview = vi.fn();
    beforeEach(() => onTogglePreview.mockClear());
    const mount = (albums: unknown[], currentPreview: string | null = null) =>
        act(() =>
            dom.root.render(
                <UnavailableAlbums unavailable={albums as never} currentPreview={currentPreview} onTogglePreview={onTogglePreview} />,
            ),
        );
    const open = async (albums: unknown[], currentPreview: string | null = null) => {
        mount(albums, currentPreview);
        await act(async () => dom.host.querySelector<HTMLButtonElement>("button")!.click());
    };

    it("says how many albums are unavailable, and lists them only once opened", async () => {
        mount([album("1"), album("2")]);
        expect(text()).toContain("2 albums unavailable");
        expect(text()).not.toContain("Album 1");
        await act(async () => dom.host.querySelector<HTMLButtonElement>("button")!.click());
        expect(text()).toContain("Album 1");
        expect(text()).toContain("Album 2");
    });

    it("shows each album with its artist, match tier and whether it is the original or a replacement", async () => {
        await open([album("1"), album("2", { attemptNumber: 2, tier: "explore" })]);
        for (const shown of ["Album 1", "Artist 1", "High Match", "original recommendation", "Album 2", "Explore", "replacement #2"]) {
            expect(text()).toContain(shown);
        }
    });

    it("plays the 30-second preview of an album that has one, and says so", async () => {
        await open([album("1")]);
        expect(text()).toContain("30s preview");
        await press(button(/^play/));
        expect(onTogglePreview).toHaveBeenCalledWith("1", "Artist 1", "Song 1");
    });

    it("offers a stop on the album whose preview sounds", async () => {
        await open([album("1")], "1");
        expect(button("pause preview of Album 1")).toBeDefined();
        expect(button(/^play/)).toBeUndefined();
    });

    it("names the preview's button by what a press does: play when idle", async () => {
        await open([album("1")]);
        expect(button("play preview of Album 1")).toBeDefined();
    });

    it("gives an album with no preview no working play button", async () => {
        await open([album("1", { previewUrl: null })]);
        expect(text()).not.toContain("30s preview");
        const play = button(/^play/);
        expect(play?.disabled).toBe(true);
        await press(play);
        expect(onTogglePreview).not.toHaveBeenCalled();
    });
});

describe("a Deezer playlist's songs", () => {
    const mount = async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        await act(async () =>
            dom.root.render(<QueryClientProvider client={client}><DeezerPlaylistDetailPage /></QueryClientProvider>),
        );
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    };

    it("shows each song's title, artist, album and length", async () => {
        await mount();
        for (const shown of ["Has Preview", "Artist One", "Album One", "3:05", "No Preview", "Artist Two", "Album Two", "1:01"]) {
            expect(text()).toContain(shown);
        }
    });

    it("plays a preview from the song's play button, and again from the row", async () => {
        await mount();
        await press(button("play preview of Has Preview"));
        expect(preview.toggle).toHaveBeenCalledTimes(1);
        expect(preview.toggle.mock.calls[0][0]).toBe("d1");

        const row = dom.host.querySelectorAll<HTMLElement>("[data-track-index]")[0];
        await act(async () => row.click());
        expect(preview.toggle).toHaveBeenCalledTimes(2);
    });

    it("offers a stop on the song whose preview sounds", async () => {
        preview.previewId = "d1";
        preview.playing = true;
        await mount();
        expect(button("pause preview of Has Preview")).toBeDefined();
    });

    it("offers the same stop while that preview is still loading, since a press ends it", async () => {
        preview.previewId = "d1";
        preview.playing = false;
        await mount();
        expect(button("pause preview of Has Preview")).toBeDefined();
        expect(button("play preview of Has Preview")).toBeUndefined();
    });

    it("marks a song with no preview, and neither its play button nor its row starts anything", async () => {
        await mount();
        const row = dom.host.querySelectorAll<HTMLElement>("[data-track-index]")[1];
        expect(row.getAttribute("title")).toBe("no preview available");
        const play = row.querySelector<HTMLButtonElement>("button")!;
        expect(play.disabled).toBe(true);
        await press(play);
        await act(async () => row.click());
        expect(preview.toggle).not.toHaveBeenCalled();
    });
});
