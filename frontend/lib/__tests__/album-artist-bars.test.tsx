/**
 * The album page and the artist page sit on the same header and action bar pieces. What a person sees and can do:
 * which actions each offers, what play and shuffle do, the download button's names and pending state, and the
 * headers' title and meta line.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

const audio = {
    isPlaying: false,
    queueSource: null as string | null,
    pause: vi.fn(),
    resumeWithGesture: vi.fn(async () => undefined),
};

vi.mock("@/lib/audio-state-context", () => ({
    useCurrentMedia: () => ({ currentTrack: null }),
    useQueueState: () => ({ currentQueueSource: audio.queueSource }),
}));
vi.mock("@/lib/audio-playback-context", () => ({ useAudioPlayback: () => ({ isPlaying: audio.isPlaying }) }));
vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({ pause: audio.pause, resumeWithGesture: audio.resumeWithGesture }),
}));
vi.mock("@/components/MetadataEditControls", () => ({ MetadataEditControls: () => null }));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("next/link", () => ({
    default: ({ children, href }: { children?: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

import { AlbumActionBar } from "@/features/album/components/AlbumActionBar";
import { ArtistActionBar } from "@/features/artist/components/ArtistActionBar";
import { AlbumHero } from "@/features/album/components/AlbumHero";
import { ArtistHero } from "@/features/artist/components/ArtistHero";

const dom = mountHost();

beforeEach(() => {
    audio.isPlaying = false;
    audio.queueSource = null;
    audio.pause.mockClear();
    audio.resumeWithGesture.mockClear();
});

const nameOf = (b: HTMLButtonElement) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim();
const names = () => [...dom.host.querySelectorAll("button")].map(nameOf);
const button = (name: string) => [...dom.host.querySelectorAll("button")].find((b) => nameOf(b) === name)!;
const click = (name: string) => act(async () => button(name).click());

function albumBar(album: Record<string, unknown> = {}, props: Record<string, unknown> = {}) {
    const calls = { play: vi.fn(), shuffle: vi.fn(), playlist: vi.fn(), download: vi.fn(), del: vi.fn() };
    act(() =>
        dom.root.render(
            <AlbumActionBar
                album={{ id: "al-1", title: "Thriller", owned: true, mbid: "m1", ...album } as never}
                source="library"
                onPlayAll={calls.play}
                onShuffle={calls.shuffle}
                onDownloadAlbum={calls.download}
                onAddToPlaylist={calls.playlist}
                onDelete={calls.del}
                isPendingDownload={false}
                {...props}
            />,
        ),
    );
    return calls;
}

function artistBar(props: Record<string, unknown> = {}) {
    const calls = { play: vi.fn(), shuffle: vi.fn(), radio: vi.fn(), download: vi.fn(), del: vi.fn() };
    act(() =>
        dom.root.render(
            <ArtistActionBar
                artistId="ar-1"
                albums={[{ id: "a", title: "a", owned: true } as never]}
                source="library"
                onPlayAll={calls.play}
                onShuffle={calls.shuffle}
                onDownloadAll={calls.download}
                onStartRadio={calls.radio}
                onDelete={calls.del}
                isPendingDownload={false}
                {...props}
            />,
        ),
    );
    return calls;
}

describe("the album action bar", () => {
    it("offers play, shuffle, add to playlist and delete on an owned album, and starts the right thing", async () => {
        const calls = albumBar();
        expect(names()).toEqual(["play all", "shuffle play", "add to playlist", "delete album"]);

        await click("play all");
        await click("shuffle play");
        await click("add to playlist");
        await click("delete album");

        expect(calls.play).toHaveBeenCalledTimes(1);
        expect(calls.shuffle).toHaveBeenCalledTimes(1);
        expect(calls.playlist).toHaveBeenCalledTimes(1);
        expect(calls.del).toHaveBeenCalledTimes(1);
    });

    it("offers only a download on an album that is not owned", async () => {
        const calls = albumBar({ owned: false });
        expect(names()).toEqual(["download"]);

        await click("download");
        expect(calls.download).toHaveBeenCalledTimes(1);
    });

    it("pauses this album while its queue sounds, and starts it when another queue sounds", async () => {
        audio.isPlaying = true;
        audio.queueSource = "album:al-1";
        const calls = albumBar();
        expect(names()[0]).toBe("pause");
        await click("pause");
        expect(audio.pause).toHaveBeenCalledTimes(1);
        expect(calls.play).not.toHaveBeenCalled();

        audio.queueSource = "album:other";
        const again = albumBar();
        await click("play all");
        expect(again.play).toHaveBeenCalledTimes(1);
    });

    it("says resume, and resumes, while this album's queue is loaded and paused", async () => {
        // A reload restores the queue with the page it came from, songs added to it and all.
        audio.queueSource = "album:al-1";
        const calls = albumBar();
        expect(names()[0]).toBe("resume");
        await click("resume");
        expect(audio.resumeWithGesture).toHaveBeenCalledTimes(1);
        expect(calls.play).not.toHaveBeenCalled();
    });

    it("shows a pending download as disabled", () => {
        albumBar({ owned: false }, { isPendingDownload: true });
        expect((button("downloading...") as HTMLButtonElement).disabled).toBe(true);
    });
});

describe("the artist action bar", () => {
    it("offers play, shuffle, radio, delete and download all on a library artist, and starts the right thing", async () => {
        const calls = artistBar();
        expect(names()).toEqual(["play all", "shuffle play", "start artist radio", "delete artist", "download all"]);

        await click("play all");
        await click("shuffle play");
        await click("start artist radio");
        await click("delete artist");
        await click("download all");

        expect(calls.play).toHaveBeenCalledTimes(1);
        expect(calls.shuffle).toHaveBeenCalledTimes(1);
        expect(calls.radio).toHaveBeenCalledTimes(1);
        expect(calls.del).toHaveBeenCalledTimes(1);
        expect(calls.download).toHaveBeenCalledTimes(1);
    });

    it("says pause while this artist's queue sounds, and resume while it is paused", async () => {
        audio.queueSource = "artist:ar-1";
        audio.isPlaying = true;
        artistBar();
        expect(names()[0]).toBe("pause");

        audio.isPlaying = false;
        const calls = artistBar();
        expect(names()[0]).toBe("resume");
        await click("resume");
        expect(audio.resumeWithGesture).toHaveBeenCalledTimes(1);
        expect(calls.play).not.toHaveBeenCalled();
    });

    it("offers no radio, delete or download for someone who may not use them", () => {
        artistBar({ source: "discovery", onDelete: undefined, onDownloadAll: undefined });
        expect(names()).toEqual(["play all", "shuffle play"]);
    });

    it("offers no download all when the artist has nothing available", () => {
        artistBar({ albums: [{ id: "a", title: "a", availability: "unavailable" } as never] });
        expect(names()).not.toContain("download all");
    });

    it("shows a pending download as disabled", () => {
        artistBar({ isPendingDownload: true });
        expect((button("downloading...") as HTMLButtonElement).disabled).toBe(true);
    });
});

describe("the album and artist headers", () => {
    it("show the album's title, artist, year and song count", () => {
        act(() =>
            dom.root.render(
                <AlbumHero
                    album={{ id: "x", title: "Thriller", year: 1982, trackCount: 9, artist: { id: "mj", name: "Michael Jackson" } } as never}
                    source="library"
                    coverUrl={null}
                    colors={null}
                    onReload={() => {}}
                />,
            ),
        );
        expect(dom.host.querySelector("h1")?.textContent).toContain("Thriller");
        expect(dom.host.textContent).toContain("Michael Jackson");
        expect(dom.host.textContent).toContain("1982");
        expect(dom.host.textContent).toContain("9 songs");
    });

    it("show the artist's name, listeners and album counts", () => {
        act(() =>
            dom.root.render(
                <ArtistHero
                    artist={{ id: "mj", name: "Michael Jackson", listeners: 1200 } as never}
                    source="library"
                    albums={[{ id: "a", title: "a", owned: true } as never, { id: "b", title: "b", owned: false } as never]}
                    heroImage={null}
                    colors={null}
                    onReload={() => {}}
                />,
            ),
        );
        expect(dom.host.querySelector("h1")?.textContent).toContain("Michael Jackson");
        expect(dom.host.textContent).toContain("1,200 listeners");
        expect(dom.host.textContent).toContain("2 albums");
        expect(dom.host.textContent).toContain("1 owned");
    });
});
