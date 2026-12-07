/**
 * The rows of the album's song list and the library's song list are memoised, so a row only draws again when what it
 * shows changes. A press on a row still has to run the list's latest play callback, and with the list as it is now:
 * after the list is replaced or reordered, never the one the row last drew with.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

const audio = { isPlaying: false, currentTrack: null as { id: string } | null };
vi.mock("@/lib/audio-state-context", () => ({
    useCurrentMedia: () => ({ currentTrack: audio.currentTrack }),
    useQueueState: () => ({ currentQueueSource: null }),
}));
vi.mock("@/lib/audio-playback-context", () => ({ useAudioPlayback: () => ({ isPlaying: audio.isPlaying }) }));
vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({ pause: vi.fn(), resumeWithGesture: vi.fn(async () => undefined) }),
}));
vi.mock("@/lib/api", () => ({ api: { getCoverArtUrl: (id: string) => `/cover/${id}` } }));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
const playlistSelector = vi.hoisted(() => ({ props: null as { isOpen: boolean; trackIds: string[] } | null }));
vi.mock("@/components/ui/PlaylistSelector", () => ({
    PlaylistSelector: (props: { isOpen: boolean; trackIds: string[] }) => {
        playlistSelector.props = props;
        return null;
    },
}));
vi.mock("@/features/library/components/LibraryGrid", () => ({ LibraryListStatus: () => null }));
vi.mock("@/hooks/useDoubleTap", () => ({
    useDoubleTap: (callback: () => void) => ({ onTouchEnd: () => {}, onDoubleClick: callback }),
    useDoubleTapList: () => () => {},
}));

import { TrackList as AlbumTrackList } from "@/features/album/components/TrackList";
import { TracksList as LibraryTracksList } from "@/features/library/components/TracksList";

const dom = mountHost();

beforeEach(() => {
    audio.isPlaying = false;
    audio.currentTrack = null;
});

const albumTrack = (id: string) => ({ id, title: `Song ${id}`, duration: 100, trackNumber: 1 });
const libraryTrack = (id: string) => ({
    id,
    title: `Song ${id}`,
    duration: 100,
    album: { id: "al", title: "Album", artist: { id: "ar", name: "Artist" } },
});

/** The play button of the row at this place. */
const playButton = (place: number) =>
    dom.host.querySelectorAll<HTMLElement>("[data-track-index], [data-tv-card-index]")[place].querySelector("button")!;

describe("the album's song list", () => {
    const render = (tracks: string[], onPlayTrack: (t: { id: string }, i: number) => void) =>
        act(() =>
            dom.root.render(
                <AlbumTrackList
                    tracks={tracks.map(albumTrack) as never}
                    album={{ id: "al", title: "Album", artist: { name: "Artist" } } as never}
                    source="library"
                    currentTrackId={undefined}
                    onPlayTrack={onPlayTrack as never}
                    onAddToQueue={() => {}}
                    onAddToPlaylist={() => {}}
                    previewTrack={null}
                    onPreview={() => {}}
                />,
            ),
        );

    it("calls the latest play callback when the list is given a new one and nothing else changes", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render(["a", "b"], first);
        render(["a", "b"], second);

        await act(async () => playButton(1).click());

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
        expect(second.mock.calls[0][0]).toMatchObject({ id: "b" });
        expect(second.mock.calls[0][1]).toBe(1);
    });

    it("plays the song and place the row has now after the list is reordered", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render(["a", "b", "c"], first);
        render(["c", "b", "a"], second);

        await act(async () => playButton(0).click());

        expect(first).not.toHaveBeenCalled();
        expect(second.mock.calls[0][0]).toMatchObject({ id: "c" });
        expect(second.mock.calls[0][1]).toBe(0);
    });

    it("is one tab stop a song: the play button, not the row; the remote's Enter on the row still plays", async () => {
        const onPlayTrack = vi.fn();
        render(["a", "b"], onPlayTrack);
        const row = dom.host.querySelectorAll<HTMLElement>("[data-track-index]")[1];

        expect(row.tabIndex).toBeLessThan(0);
        expect(playButton(1).tabIndex).toBeGreaterThanOrEqual(0);

        await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
        expect(onPlayTrack).toHaveBeenCalledTimes(1);
        expect(onPlayTrack.mock.calls[0][0]).toMatchObject({ id: "b" });
    });
});

describe("the library's song list", () => {
    const render = (tracks: string[], onPlay: (tracks: unknown[], startIndex?: number) => void) =>
        act(() =>
            dom.root.render(
                <LibraryTracksList tracks={tracks.map(libraryTrack) as never} onPlay={onPlay} onAddToQueue={() => {}} />,
            ),
        );

    it("is one tab stop a song: the play button, not the row", () => {
        render(["a", "b"], vi.fn());
        const row = dom.host.querySelectorAll<HTMLElement>("[data-tv-card]")[1];

        expect(row.tabIndex).toBeLessThan(0);
        expect(playButton(1).tabIndex).toBeGreaterThanOrEqual(0);
    });

    it("plays the list as it is now, through the latest callback, when the list is replaced with the same songs", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render(["a", "b"], first);
        render(["a", "b"], second);

        await act(async () => playButton(1).click());

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
        expect(second.mock.calls[0][1]).toBe(1);
    });

    it("plays the reordered list from the place the row has now", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render(["a", "b", "c"], first);
        render(["c", "b", "a"], second);

        await act(async () => playButton(0).click());

        expect(first).not.toHaveBeenCalled();
        const [queue, start] = second.mock.calls[0];
        expect((queue as { id: string }[]).map((t) => t.id)).toEqual(["c", "b", "a"]);
        expect(start).toBe(0);
    });
});

describe("the library's song list, a phone row's ⋯ menu", () => {
    type Props = Partial<React.ComponentProps<typeof LibraryTracksList>>;
    const render = (props: Props = {}) =>
        act(() =>
            dom.root.render(
                <LibraryTracksList tracks={["a", "b"].map(libraryTrack) as never} onPlay={() => {}} onAddToQueue={() => {}} {...props} />,
            ),
        );
    const moreButton = (title: string) => dom.host.querySelector<HTMLButtonElement>(`button[aria-label="more for ${title}"]`)!;
    const menu = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Song b"]');
    const menuItem = (name: string) =>
        Array.from(menu()?.querySelectorAll("button") ?? []).find((b) => b.textContent?.trim() === name);

    it("opens a menu for that song from its ⋯ button, and the button says the menu is open", async () => {
        render();
        expect(menu()).toBeNull();

        await act(async () => moreButton("Song b").click());

        expect(menu()).not.toBeNull();
        expect(moreButton("Song b").getAttribute("aria-expanded")).toBe("true");
        expect(menuItem("add to queue")).toBeDefined();
        expect(menuItem("add to playlist")).toBeDefined();
    });

    it("adds that song to the queue, closes, and does not play the row", async () => {
        const onAddToQueue = vi.fn();
        const onPlay = vi.fn();
        render({ onAddToQueue, onPlay });

        await act(async () => moreButton("Song b").click());
        await act(async () => menuItem("add to queue")!.click());

        expect(onAddToQueue).toHaveBeenCalledTimes(1);
        expect(onAddToQueue.mock.calls[0][0]).toMatchObject({ id: "b" });
        expect(onPlay).not.toHaveBeenCalled();
        expect(menu()).toBeNull();
    });

    it("opens the playlist picker for that song", async () => {
        render();
        await act(async () => moreButton("Song b").click());
        await act(async () => menuItem("add to playlist")!.click());

        expect(playlistSelector.props).toMatchObject({ isOpen: true, trackIds: ["b"] });
        expect(menu()).toBeNull();
    });

    it("does not play the row from the ⋯ button, and a tap on the dimmed page closes the menu without reopening it", async () => {
        const onPlay = vi.fn();
        render({ onPlay });
        await act(async () => moreButton("Song b").click());

        const scrim = document.querySelector<HTMLElement>('[data-testid="sheet-scrim"]')!;
        await act(async () => {
            scrim.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        });
        expect(menu()).not.toBeNull();
        await act(async () => scrim.click());

        expect(menu()).toBeNull();
        expect(onPlay).not.toHaveBeenCalled();
    });

    it("offers delete only where the list can delete, and deletes that song", async () => {
        render();
        await act(async () => moreButton("Song b").click());
        expect(menuItem("delete")).toBeUndefined();

        const onDelete = vi.fn();
        render({ onDelete });
        await act(async () => menuItem("delete")!.click());

        expect(onDelete).toHaveBeenCalledWith("b", "Song b");
        expect(menu()).toBeNull();
    });

    it("closes on Escape and on a press outside, with focus back on the ⋯ button", async () => {
        render();
        await act(async () => moreButton("Song b").click());
        await act(async () => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(menu()).toBeNull();
        expect(document.activeElement).toBe(moreButton("Song b"));

        await act(async () => moreButton("Song b").click());
        await act(async () => {
            document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        });
        expect(menu()).toBeNull();
        expect(document.activeElement).toBe(moreButton("Song b"));
    });
});

describe("the album's song list, the other buttons of a row", () => {
    type Props = Partial<React.ComponentProps<typeof AlbumTrackList>>;
    const render = (props: Props, titles: Record<string, string> = {}) =>
        act(() =>
            dom.root.render(
                <AlbumTrackList
                    tracks={["a", "b"].map((id) => ({ ...albumTrack(id), title: titles[id] ?? `Song ${id}` })) as never}
                    album={{ id: "al", title: "Album", artist: { name: "Artist" } } as never}
                    source="library"
                    currentTrackId={undefined}
                    onPlayTrack={() => {}}
                    onAddToQueue={() => {}}
                    onAddToPlaylist={() => {}}
                    previewTrack={null}
                    onPreview={() => {}}
                    {...props}
                />,
            ),
        );
    const button = (label: string, place = 1) =>
        dom.host.querySelectorAll<HTMLElement>("[data-track-index]")[place].querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

    it("add to queue calls the latest callback", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render({ onAddToQueue: first });
        render({ onAddToQueue: second });
        await act(async () => button("add to queue").click());
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
        expect(second.mock.calls[0][0]).toMatchObject({ id: "b" });
    });

    it("add to playlist calls the latest callback", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render({ onAddToPlaylist: first });
        render({ onAddToPlaylist: second });
        await act(async () => button("add to playlist").click());
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledWith("b");
    });

    it("preview calls the latest callback", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render({ source: "discovery", onPreview: first });
        render({ source: "discovery", onPreview: second });
        await act(async () => button("play preview of Song b").click());
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
        expect(second.mock.calls[0][0]).toMatchObject({ id: "b" });
    });

    describe("a song with only a preview", () => {
        const rowButtons = (place = 1) =>
            [...dom.host.querySelectorAll<HTMLElement>("[data-track-index]")[place].querySelectorAll("button")];
        const labelsOf = (place = 1) => rowButtons(place).map((b) => b.getAttribute("aria-label"));

        it("has one button for the preview, named for it, and no second preview button", () => {
            render({ source: "discovery" });
            expect(labelsOf()).toEqual(["play preview of Song b"]);
        });

        it("names that button for pausing, and shows pause, from the moment its preview starts loading", () => {
            render({ source: "discovery", previewTrack: "b" });
            expect(labelsOf()).toEqual(["pause preview of Song b"]);
            expect(labelsOf(0)).toEqual(["play preview of Song a"]);
        });

        it("a double click on the row starts its preview, and never stops one that is under way", async () => {
            const onPreview = vi.fn();
            const row = () => dom.host.querySelectorAll<HTMLElement>("[data-track-index]")[1];
            const doubleClick = () =>
                act(async () => void row().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
            render({ source: "discovery", onPreview });
            await doubleClick();
            expect(onPreview).toHaveBeenCalledTimes(1);
            onPreview.mockClear();
            render({ source: "discovery", onPreview, previewTrack: "b" });
            await doubleClick();
            expect(onPreview).not.toHaveBeenCalled();
            render({ source: "discovery", onPreview, previewTrack: "a" });
            await doubleClick();
            expect(onPreview).toHaveBeenCalledTimes(1);
        });

        it("keeps play wording when only the library player is sounding that id", () => {
            audio.isPlaying = true;
            render({ source: "discovery", currentTrackId: "b" });
            expect(labelsOf()).toEqual(["play preview of Song b"]);
        });

        it("previews once when the row button is pressed", async () => {
            const onPreview = vi.fn();
            const onPlayTrack = vi.fn();
            render({ source: "discovery", onPreview, onPlayTrack });
            await act(async () => rowButtons()[0].click());
            expect(onPreview).toHaveBeenCalledTimes(1);
            expect(onPreview.mock.calls[0][0]).toMatchObject({ id: "b" });
            expect(onPlayTrack).not.toHaveBeenCalled();
        });

        it("is one tab stop, and Enter on the row previews", async () => {
            const onPreview = vi.fn();
            render({ source: "discovery", onPreview });
            expect(rowButtons().filter((b) => b.tabIndex >= 0)).toHaveLength(1);
            const row = dom.host.querySelectorAll<HTMLElement>("[data-track-index]")[1];
            await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
            expect(onPreview).toHaveBeenCalledTimes(1);
        });

        it("covers a missing song on a library album, while its library neighbours are unchanged", () => {
            act(() =>
                dom.root.render(
                    <AlbumTrackList
                        tracks={[albumTrack("a"), { ...albumTrack("b"), isMissing: true }] as never}
                        album={{ id: "al", title: "Album", artist: { name: "Artist" } } as never}
                        source="library"
                        currentTrackId={undefined}
                        onPlayTrack={() => {}}
                        onAddToQueue={() => {}}
                        onAddToPlaylist={() => {}}
                        previewTrack={null}
                        onPreview={() => {}}
                    />,
                ),
            );
            expect(labelsOf(0)).toEqual(["play Song a", "add to queue", "add to playlist"]);
            expect(labelsOf(1)).toEqual(["play preview of Song b"]);
        });
    });

    it("a song edited in place shows its new title and hands the new song to a callback", async () => {
        const play = vi.fn();
        render({ onPlayTrack: play });
        render({ onPlayTrack: play }, { b: "Song b, remastered" });
        expect(dom.host.textContent).toContain("Song b, remastered");
        await act(async () => playButton(1).click());
        expect(play.mock.calls[0][0]).toMatchObject({ title: "Song b, remastered" });
    });
});

describe("the library's song list, the other buttons of a row", () => {
    const render = (props: Partial<React.ComponentProps<typeof LibraryTracksList>>, titles: Record<string, string> = {}) =>
        act(() =>
            dom.root.render(
                <LibraryTracksList
                    tracks={["a", "b"].map((id) => ({ ...libraryTrack(id), title: titles[id] ?? `Song ${id}` })) as never}
                    onPlay={() => {}}
                    onAddToQueue={() => {}}
                    {...props}
                />,
            ),
        );
    const button = (title: string, place = 1) =>
        dom.host.querySelectorAll<HTMLElement>("[data-tv-card-index]")[place].querySelector<HTMLElement>(`[title="${title}"]`)!;

    it("add to queue calls the latest callback", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render({ onAddToQueue: first });
        render({ onAddToQueue: second });
        await act(async () => button("add to queue").click());
        expect(first).not.toHaveBeenCalled();
        expect(second.mock.calls[0][0]).toMatchObject({ id: "b" });
    });

    it("delete calls the latest callback, and appears and goes with it", async () => {
        const first = vi.fn();
        const second = vi.fn();
        render({ onDelete: first });
        render({ onDelete: second });
        await act(async () => button("delete track").click());
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledWith("b", "Song b");

        render({});
        expect(dom.host.querySelector('[title="delete track"]')).toBeNull();
        render({ onDelete: second });
        expect(dom.host.querySelector('[title="delete track"]')).not.toBeNull();
    });

    it("a song edited in place shows its new title and hands the new song to a callback", async () => {
        const add = vi.fn();
        render({ onAddToQueue: add });
        render({ onAddToQueue: add }, { b: "Song b, remastered" });
        expect(dom.host.textContent).toContain("Song b, remastered");
        await act(async () => button("add to queue").click());
        expect(add.mock.calls[0][0]).toMatchObject({ title: "Song b, remastered" });
    });
});

describe("the library's song list, on the shared row", () => {
    const render = (songs: Array<Record<string, unknown>>, onPlay: (tracks: unknown[], startIndex?: number) => void) =>
        act(() =>
            dom.root.render(
                <LibraryTracksList
                    tracks={songs.map((s) => ({ ...libraryTrack(String(s.id)), ...s })) as never}
                    onPlay={onPlay}
                    onAddToQueue={() => {}}
                />,
            ),
        );
    const numbers = () =>
        [...dom.host.querySelectorAll<HTMLElement>("[data-tv-card]")].map((r) => r.querySelector("button")!.textContent);

    it("numbers a song by its own track number, with the disc ahead of it from the second disc", () => {
        render(
            [
                { id: "a", trackNumber: 3, discNumber: 1 },
                { id: "b", trackNumber: 3, discNumber: 2 },
                { id: "c" },
            ],
            vi.fn(),
        );
        expect(numbers()).toEqual(["3", "2-03", "3"]);
    });

    it("words the play button with the song, and marks the row for the page's row scripts", () => {
        render([{ id: "a" }, { id: "b" }], vi.fn());
        expect(playButton(1).getAttribute("aria-label")).toBe("play Song b");
        expect(dom.host.querySelectorAll("[data-track-index]")).toHaveLength(2);
    });

    it("plays the song when Enter is pressed on its focused row", async () => {
        const onPlay = vi.fn();
        render([{ id: "a" }, { id: "b" }], onPlay);
        const row = dom.host.querySelectorAll<HTMLElement>("[data-tv-card]")[1];
        await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
        expect(onPlay).toHaveBeenCalledTimes(1);
        expect(onPlay.mock.calls[0][1]).toBe(1);
    });
});
