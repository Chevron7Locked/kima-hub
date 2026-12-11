import { api } from "@/lib/api";
import type { PlaylistTrack } from "@/lib/playlist-track";

/** How far gathering a result goes before it stops, so a runaway limit cannot pull the whole library into the queue. */
const RESULT_CAP = 5000;

/** One request's page of a result. */
const PAGE_SIZE = 500;

/**
 * The songs a smart playlist's result holds, gathered page by page from its items route. Playback starts from any
 * song of the whole result, so it is gathered whole before the queue is built, up to the safety cap.
 */
export async function fetchSmartPlaylistResult(id: string): Promise<PlaylistTrack[]> {
    const tracks: PlaylistTrack[] = [];
    let total = Number.POSITIVE_INFINITY;
    while (tracks.length < total && tracks.length < RESULT_CAP) {
        const answer = await api.getSmartPlaylistItems(id, { offset: tracks.length, limit: PAGE_SIZE });
        total = answer.total;
        if (answer.tracks.length === 0) break;
        tracks.push(...answer.tracks);
    }
    return tracks.slice(0, RESULT_CAP);
}
