/** The artist page's play and shuffle: one request for the server's queue, played as the artist's own queue. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const playTracks = vi.fn();
const getArtistPlayTracks = vi.fn();
const getAlbum = vi.fn();
const notifyError = vi.fn();

vi.mock("@/lib/audio-context", () => ({ useAudioControls: () => ({ playTracks }) }));
vi.mock("@/lib/notify", () => ({ notify: { error: (...args: unknown[]) => notifyError(...args) } }));
vi.mock("@/lib/api", () => ({
    api: { getArtistPlayTracks: (id: string) => getArtistPlayTracks(id), getAlbum: (id: string) => getAlbum(id) },
}));

import { useArtistActions } from "@/features/artist/hooks/useArtistActions";

const dom = mountHost();
let actions: ReturnType<typeof useArtistActions>;
function Probe() {
    const seen = useArtistActions();
    useEffect(() => {
        actions = seen;
    }, [seen]);
    return null;
}

const artist = { id: "ar1", name: "Artist" };
const queue = [
    { id: "n1", displayTitle: "Edited", album: { id: "a2" } },
    { id: "n2", album: { id: "a2" } },
    { id: "o1", album: { id: "a1" } },
];

beforeEach(async () => {
    playTracks.mockClear();
    getArtistPlayTracks.mockReset();
    getAlbum.mockReset();
    notifyError.mockClear();
    getArtistPlayTracks.mockResolvedValue({ artist, tracks: queue });
    await act(async () => dom.root.render(<Probe />));
});

describe("useArtistActions", () => {
    it("plays the server's queue as it is, with one request and no per-album reads", async () => {
        await actions.playAll(artist);
        expect(getArtistPlayTracks).toHaveBeenCalledTimes(1);
        expect(getArtistPlayTracks).toHaveBeenCalledWith("ar1");
        expect(getAlbum).not.toHaveBeenCalled();
        expect(playTracks).toHaveBeenCalledWith(queue, 0, { source: "artist:ar1" });
    });

    it("shuffles the same songs, as the artist's own queue", async () => {
        await actions.shufflePlay(artist);
        const [played, index, options] = playTracks.mock.calls[0];
        expect([...played.map((t: { id: string }) => t.id)].sort()).toEqual(["n1", "n2", "o1"]);
        expect(index).toBe(0);
        expect(options).toEqual({ source: "artist:ar1" });
    });

    it("plays nothing, and asks for nothing, when there is no artist", async () => {
        await actions.playAll(null);
        expect(getArtistPlayTracks).not.toHaveBeenCalled();
        expect(playTracks).not.toHaveBeenCalled();
    });

    it("plays nothing for an artist with no songs", async () => {
        getArtistPlayTracks.mockResolvedValueOnce({ artist, tracks: [] });
        await actions.playAll(artist);
        expect(getArtistPlayTracks).toHaveBeenCalledTimes(1);
        expect(playTracks).not.toHaveBeenCalled();
    });

    it("tells the tray, once per artist play, when the queue cannot be read", async () => {
        getArtistPlayTracks.mockRejectedValue(new Error("down"));
        await actions.playAll(artist);
        await actions.shufflePlay(artist);
        expect(playTracks).not.toHaveBeenCalled();
        expect(notifyError).toHaveBeenCalledTimes(2);
        expect(notifyError).toHaveBeenCalledWith("couldn't play this artist", { groupKey: "artist-play-failed" });
    });

    it("tells the tray nothing when there is simply nothing to play", async () => {
        getArtistPlayTracks.mockResolvedValueOnce({ artist, tracks: [] });
        await actions.playAll(artist);
        expect(notifyError).not.toHaveBeenCalled();
    });
});
