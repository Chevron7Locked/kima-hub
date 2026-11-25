import type { VibePathTrack, VibeTrack } from "./api";
import type { Track } from "./audio-state-context";

/** A song from /vibe/similar, /vibe/search or /vibe/alchemy, as the queue holds it. */
export function vibeTrackToTrack(t: Pick<VibeTrack, "id" | "title" | "displayTitle" | "duration" | "artist" | "album">): Track {
    return {
        id: t.id,
        title: t.title,
        displayTitle: t.displayTitle,
        duration: t.duration,
        artist: { name: t.artist.name, id: t.artist.id },
        album: { title: t.album.title, coverArt: t.album.coverUrl ?? undefined, id: t.album.id },
    };
}

/** A song from /vibe/path, which sends album and artist flattened, as the queue holds it. */
export function vibePathTrackToTrack(t: VibePathTrack): Track {
    return {
        id: t.id,
        title: t.title,
        displayTitle: t.displayTitle,
        duration: t.duration,
        artist: { name: t.artistName, id: t.artistId },
        album: { title: t.albumTitle, coverArt: t.albumCoverUrl ?? undefined, id: t.albumId },
    };
}
