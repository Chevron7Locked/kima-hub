import type { Track } from "./audio-state-context";
import { isGeneratedKey } from "./queue-key";

/** A song as the playlist endpoints send it; older rows can lack an album or artist. */
export interface PlaylistTrack {
    id: string;
    title: string;
    displayTitle?: string | null;
    duration: number;
    album?: { id?: string; title?: string; coverArt?: string; artist?: { id?: string; name?: string } };
}

/**
 * One song of a playlist as the server lists it. `unavailable` marks a song that stopped playing (its file is
 * missing or unreadable, or its album left the library): the playlist still lists it, and nothing plays it.
 */
export interface PlaylistEntry {
    id: string;
    track: PlaylistTrack;
    unavailable?: boolean;
}

/**
 * The queue to play from a listed playlist: its playable songs in order. `index` is a place in the whole list, `start`
 * that song's place in the queue. Null when nothing can play: no playable song, or the song asked for is unavailable.
 */
export function playablePlaylist(
    items: PlaylistEntry[],
    index = 0,
): { tracks: Track[]; start: number } | null {
    if (items[index]?.unavailable) return null;
    // Each entry is keyed by its item's id, so the page can tell which row of a repeated song is playing.
    const tracks = items
        .filter((item) => !item.unavailable)
        .map((item) => ({ ...playlistTrackToAudio(item.track), queueKey: item.id }));
    if (tracks.length === 0) return null;
    const start = items.slice(0, index).filter((item) => !item.unavailable).length;
    return { tracks, start };
}

/**
 * The item of this playlist that is playing: the one whose id is the playing queue entry's key. A queue not from this
 * playlist has a generated key or none; the song then marks its first row. Null when nothing from the list is playing.
 */
export function playingItemId(
    items: PlaylistEntry[] | undefined,
    playingKey: string | null,
    playingTrackId: string | undefined,
): string | null {
    if (!items || !playingTrackId) return null;
    if (playingKey) {
        const own = items.find((item) => item.id === playingKey && !item.unavailable);
        if (own) return own.id;
        // An item's own entry that the list no longer holds (removed, or now unavailable) stands for no other row.
        if (!isGeneratedKey(playingKey)) return null;
    }
    return items.find((item) => !item.unavailable && item.track.id === playingTrackId)?.id ?? null;
}

/** A playlist's song as the player takes it. */
export function playlistTrackToAudio(track: PlaylistTrack): Track {
    return {
        id: track.id,
        title: track.title,
        displayTitle: track.displayTitle,
        artist: { name: track.album?.artist?.name || "Unknown", id: track.album?.artist?.id },
        album: { title: track.album?.title || "Unknown", coverArt: track.album?.coverArt, id: track.album?.id },
        duration: track.duration,
    };
}
