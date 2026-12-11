import { api } from "@/lib/api";
import type { SmartPlaylistDraft } from "./hooks";
import type { SmartTrack } from "./types";

/** One request's page of a result. */
const PAGE_SIZE = 500;

/** One page of a result, as the items and preview routes answer it. */
interface SmartPage {
    tracks: SmartTrack[];
    total: number;
}

/**
 * A whole result gathered page by page. Playback starts from any song of the whole result, so it is gathered whole
 * before the queue is built: the result is never cut here, and a playlist with no limit pulls every matching song
 * into the queue. A result that moves while it is gathered (a scan lands, a listen re-orders it) usually leaves the
 * pages short or doubled or with another total, and that is refused loudly instead of handed back as if it were the
 * whole result. One case slips past those checks: a re-order that keeps every page's rows distinct and the total
 * unchanged. Then the queue holds every song exactly once, in an order spanning the two evaluations.
 */
async function gatherPages(fetchPage: (offset: number, limit: number) => Promise<SmartPage>): Promise<SmartTrack[]> {
    const byId = new Map<string, SmartTrack>();
    let total = Number.POSITIVE_INFINITY;
    let fetched = 0;
    for (;;) {
        const answer = await fetchPage(fetched, PAGE_SIZE);
        if (total === Number.POSITIVE_INFINITY) total = answer.total;
        else if (answer.total !== total) throw new Error("the result changed while it was gathered");
        for (const track of answer.tracks) byId.set(track.id, track);
        fetched += answer.tracks.length;
        if (answer.tracks.length === 0 || fetched >= total) break;
    }
    if (byId.size !== total) throw new Error("the result changed while it was gathered");
    return [...byId.values()];
}

/** The songs a saved smart playlist's result holds, gathered page by page from its items route. */
export async function fetchSmartPlaylistResult(id: string): Promise<SmartTrack[]> {
    return gatherPages((offset, limit) => api.getSmartPlaylistItems(id, { offset, limit }));
}

/** The songs an unsaved draft's result holds, gathered page by page through the preview route. */
export async function fetchSmartPlaylistDraftResult(draft: SmartPlaylistDraft): Promise<SmartTrack[]> {
    return gatherPages((offset, pageSize) => api.previewSmartPlaylist({ ...draft, offset, pageSize }));
}
