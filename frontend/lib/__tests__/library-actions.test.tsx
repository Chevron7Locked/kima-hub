/** The collection's play and shuffle: library songs go to the player in its own song shape. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";
import type { Track } from "@/features/library/types";

const playTracks = vi.fn();
const getShuffledTracks = vi.fn();
const getArtistPlayTracks = vi.fn();
const notifyError = vi.fn();
const getAlbum = vi.fn();

vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({ playTracks, addToQueue: vi.fn() }),
}));
vi.mock("@/lib/notify", () => ({ notify: { error: (...args: unknown[]) => notifyError(...args) } }));
vi.mock("@/lib/api", () => ({
    api: {
        getShuffledTracks: (n: number) => getShuffledTracks(n),
        getArtistPlayTracks: (id: string) => getArtistPlayTracks(id),
        getAlbum: (id: string) => getAlbum(id),
    },
}));

import { useLibraryActions } from "@/features/library/hooks/useLibraryActions";

const dom = mountHost();
let actions: ReturnType<typeof useLibraryActions>;
function Probe() {
    const seen = useLibraryActions();
    useEffect(() => {
        actions = seen;
    }, [seen]);
    return null;
}

const song: Track = {
    id: "t1",
    title: "Song",
    displayTitle: "Edited song",
    duration: 200,
    album: { id: "a1", title: "Album", coverArt: "c1", artist: { id: "ar1", name: "Artist" } },
};
const asPlayed = {
    id: "t1",
    title: "Song",
    displayTitle: "Edited song",
    duration: 200,
    artist: { id: "ar1", name: "Artist" },
    album: { id: "a1", title: "Album", coverArt: "c1" },
};

beforeEach(async () => {
    playTracks.mockClear();
    getShuffledTracks.mockReset();
    getArtistPlayTracks.mockReset();
    getAlbum.mockReset();
    notifyError.mockClear();
    await act(async () => dom.root.render(<Probe />));
});

describe("useLibraryActions", () => {
    it("plays library songs from the given one", () => {
        actions.playLibraryTracks([song], 0);
        expect(playTracks).toHaveBeenCalledWith([asPlayed], 0);
    });

    it("names an unknown artist and album when the song has none", () => {
        actions.playLibraryTracks([{ id: "t2", title: "Loose", duration: 10 }]);
        expect(playTracks).toHaveBeenCalledWith(
            [expect.objectContaining({ artist: { id: undefined, name: "Unknown Artist" }, album: expect.objectContaining({ title: "Unknown Album" }) })],
            undefined,
        );
    });

    it("shuffles 500 songs the server picked, from the first", async () => {
        getShuffledTracks.mockResolvedValue({ tracks: [song] });
        await actions.shuffleLibrary();
        expect(getShuffledTracks).toHaveBeenCalledWith(500);
        expect(playTracks).toHaveBeenCalledWith([asPlayed], 0);
    });

    it("plays nothing when the shuffle comes back empty or fails", async () => {
        getShuffledTracks.mockResolvedValueOnce({ tracks: [] });
        await actions.shuffleLibrary();
        expect(notifyError).not.toHaveBeenCalled();
        getShuffledTracks.mockRejectedValueOnce(new Error("down"));
        await actions.shuffleLibrary();
        expect(playTracks).not.toHaveBeenCalled();
        expect(notifyError).toHaveBeenCalledWith("couldn't shuffle the library", { groupKey: "library-shuffle-failed" });
    });

    it("plays an artist from the server's queue of every owned album, as the artist's own queue", async () => {
        const queue = [{ id: "n1" }, { id: "n2" }, { id: "o1" }];
        getArtistPlayTracks.mockResolvedValue({ artist: { id: "ar1", name: "Artist" }, tracks: queue });
        await actions.playArtist("ar1");
        expect(getArtistPlayTracks).toHaveBeenCalledWith("ar1");
        expect(playTracks).toHaveBeenCalledWith(queue, 0, { source: "artist:ar1" });
    });

    it("plays nothing for an artist with no songs, and says nothing", async () => {
        getArtistPlayTracks.mockResolvedValueOnce({ artist: { id: "ar1", name: "Artist" }, tracks: [] });
        await actions.playArtist("ar1");
        expect(playTracks).not.toHaveBeenCalled();
        expect(notifyError).not.toHaveBeenCalled();
    });

    it("tells the tray when an artist's queue cannot be read", async () => {
        getArtistPlayTracks.mockRejectedValueOnce(new Error("down"));
        await actions.playArtist("ar1");
        expect(playTracks).not.toHaveBeenCalled();
        expect(notifyError).toHaveBeenCalledWith("couldn't play this artist", { groupKey: "artist-play-failed" });
    });

    it("tells the tray when an album cannot be played", async () => {
        getAlbum.mockRejectedValueOnce(new Error("down"));
        await actions.playAlbum("a1");
        expect(playTracks).not.toHaveBeenCalled();
        expect(notifyError).toHaveBeenCalledWith("couldn't play this album", { groupKey: "album-play-failed" });
    });
});
