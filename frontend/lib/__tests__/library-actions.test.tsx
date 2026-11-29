/** The collection's play and shuffle: library songs go to the player in its own song shape. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";
import type { Track } from "@/features/library/types";

const playTracks = vi.fn();
const getShuffledTracks = vi.fn();

vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({ playTracks, addToQueue: vi.fn() }),
}));
vi.mock("@/lib/api", () => ({ api: { getShuffledTracks: (n: number) => getShuffledTracks(n) } }));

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
        getShuffledTracks.mockRejectedValueOnce(new Error("down"));
        vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
        await actions.shuffleLibrary();
        expect(playTracks).not.toHaveBeenCalled();
    });
});
