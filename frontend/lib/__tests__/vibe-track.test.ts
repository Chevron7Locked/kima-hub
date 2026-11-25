/** A vibe answer's song becomes a queue song the same way whether it arrives nested or flattened. */
import { describe, it, expect } from "vitest";
import { vibePathTrackToTrack, vibeTrackToTrack } from "@/lib/vibe-track";

const expected = {
    id: "t1",
    title: "song",
    displayTitle: "song (live)",
    duration: 200,
    artist: { name: "band", id: "ar1" },
    album: { title: "record", coverArt: "/cover.jpg", id: "al1" },
};

describe("vibe songs as queue songs", () => {
    it("reads a nested song", () => {
        const track = vibeTrackToTrack({
            id: "t1",
            title: "song",
            displayTitle: "song (live)",
            duration: 200,
            artist: { id: "ar1", name: "band" },
            album: { id: "al1", title: "record", coverUrl: "/cover.jpg" },
        });
        expect(track).toEqual(expected);
    });

    it("reads a flattened path song", () => {
        const track = vibePathTrackToTrack({
            id: "t1",
            title: "song",
            displayTitle: "song (live)",
            duration: 200,
            albumId: "al1",
            albumTitle: "record",
            albumCoverUrl: "/cover.jpg",
            artistId: "ar1",
            artistName: "band",
        });
        expect(track).toEqual(expected);
    });

    it("leaves the cover out when the album has none", () => {
        const nested = vibeTrackToTrack({
            id: "t1",
            title: "song",
            duration: 200,
            artist: { id: "ar1", name: "band" },
            album: { id: "al1", title: "record", coverUrl: null },
        });
        const flat = vibePathTrackToTrack({
            id: "t1",
            title: "song",
            duration: 200,
            albumId: "al1",
            albumTitle: "record",
            albumCoverUrl: null,
            artistId: "ar1",
            artistName: "band",
        });
        expect(nested.album.coverArt).toBeUndefined();
        expect(flat.album.coverArt).toBeUndefined();
    });
});
