/**
 * What the player says is playing, by playback type: one mapper feeds the mini player, the TV bar and the lock screen.
 * A song without an artist name reads "unknown artist" on every surface; a book or episode keeps what its source gave.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/api", () => ({
    api: { getCoverArtUrl: (id: string, size?: number) => `cover:${id}:${size}` },
}));

import { currentMediaId, nowPlaying } from "@/lib/now-playing";
import type { CurrentMedia } from "@/lib/audio-state-context";

const none: CurrentMedia = { currentTrack: null, currentAudiobook: null, currentPodcast: null, playbackType: null };
const song = {
    id: "t1",
    title: "file title",
    displayTitle: "edited title",
    artist: { name: "Artist", id: "ar1" },
    album: { title: "Album", coverArt: "art", id: "al1" },
    duration: 200,
};
const book = { id: "b1", title: "Book", author: "Author", narrator: "Reader", coverUrl: "/audiobooks/b1/cover", duration: 9 };
const episode = { id: "p1:e1", title: "Episode", podcastTitle: "Show", coverUrl: "/podcasts/p1/cover", duration: 5 };

describe("nowPlaying", () => {
    it("maps a song with its edited title, album, sized cover and links", () => {
        expect(nowPlaying({ ...none, currentTrack: song, playbackType: "track" }, 96)).toEqual({
            title: "edited title",
            artist: "Artist",
            album: "Album",
            coverUrl: "cover:art:96",
            albumLink: "/album/al1",
            artistLink: "/artist/ar1",
            mediaLink: "/album/al1",
        });
    });

    it("names a missing artist and album the same way for every surface", () => {
        const bare = { ...song, artist: { name: "" }, album: { title: "" } };
        const shown = nowPlaying({ ...none, currentTrack: bare, playbackType: "track" }, 512);
        expect(shown).toMatchObject({
            artist: "unknown artist",
            album: "unknown album",
            coverUrl: null,
            albumLink: null,
            artistLink: null,
        });
    });

    it("maps an audiobook, with the narrator as its album line", () => {
        const shown = nowPlaying({ ...none, currentAudiobook: book, playbackType: "audiobook" }, 512);
        expect(shown).toEqual({
            title: "Book",
            artist: "Author",
            album: "narrated by Reader",
            coverUrl: "cover:/audiobooks/b1/cover:512",
            albumLink: null,
            artistLink: null,
            mediaLink: "/audiobooks/b1",
        });
        const unnarrated = { ...none, currentAudiobook: { ...book, narrator: undefined }, playbackType: "audiobook" as const };
        expect(nowPlaying(unnarrated, 96)?.album).toBe("audiobook");
    });

    it("maps a podcast episode to its show's page", () => {
        expect(nowPlaying({ ...none, currentPodcast: episode, playbackType: "podcast" }, 100)).toEqual({
            title: "Episode",
            artist: "Show",
            album: "podcast",
            coverUrl: "cover:/podcasts/p1/cover:100",
            albumLink: null,
            artistLink: null,
            mediaLink: "/podcasts/p1",
        });
    });

    it("keeps an empty author or show empty, and has no cover when the source gave none", () => {
        const emptyBook = { ...none, currentAudiobook: { ...book, author: "", coverUrl: null }, playbackType: "audiobook" as const };
        expect(nowPlaying(emptyBook, 96)).toMatchObject({ artist: "", coverUrl: null });
    });

    it("is null when nothing, or nothing of the playing type, is loaded", () => {
        expect(nowPlaying(none, 96)).toBeNull();
        expect(nowPlaying({ ...none, currentTrack: song, playbackType: "podcast" }, 96)).toBeNull();
    });
});

describe("currentMediaId", () => {
    it("is the loaded song, book or episode id, else null", () => {
        expect(currentMediaId({ ...none, currentTrack: song })).toBe("t1");
        expect(currentMediaId({ ...none, currentAudiobook: book })).toBe("b1");
        expect(currentMediaId({ ...none, currentPodcast: episode })).toBe("p1:e1");
        expect(currentMediaId(none)).toBeNull();
    });
});
