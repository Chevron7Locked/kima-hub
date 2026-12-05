/**
 * Which Discover week status the page shows, given one just heard from the server (a live event, a read, or the reply
 * to a generate or cancel). A week only moves forward: downloading, then scanning, then ended. A status for a stage
 * its week has already passed was sent or read before a newer one arrived, so the status shown stays. Every status
 * heard goes through this module, whose answer is what the `DISCOVER_STATUS_KEY` cache holds. A read tells what was
 * true when it started, so it shows only if no status shown since was heard after that. A status naming no running week
 * otherwise applies; the ended week it names as `lastBatchId` counts as heard ended.
 */
import type { QueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

export type DiscoverBatchStatus = Awaited<ReturnType<typeof api.getDiscoverBatchStatus>>;

export const DISCOVER_STATUS_KEY = ["discover-batch-status"];
const STAGE = { downloading: 1, scanning: 2, ended: 3 } as const;
const stageOf = (status: DiscoverBatchStatus) =>
    !status.active ? STAGE.ended : status.status === "scanning" ? STAGE.scanning : STAGE.downloading;

// Per cache, kept across stream reconnects and gone with a reload: the furthest status heard for each week, a clock
// ticking once per status heard or read started, and the tick at which the newest status shown was true.
interface Heard {
    furthest: Map<string, DiscoverBatchStatus>;
    clock: number;
    shownAt: number;
}
const heardByCache = new WeakMap<QueryClient, Heard>();

function heardFor(queryClient: QueryClient): Heard {
    let heard = heardByCache.get(queryClient);
    if (!heard) {
        heard = { furthest: new Map(), clock: 0, shownAt: 0 };
        heardByCache.set(queryClient, heard);
    }
    return heard;
}

// An ended week stays ended, so a status naming one counts however old it is.
function rememberEnded({ furthest }: Heard, status: DiscoverBatchStatus) {
    if (!status.active && status.lastBatchId) {
        furthest.set(status.lastBatchId, { active: false, status: null, batchId: status.lastBatchId });
    }
}

// What to show for a status true at tick `at`; one refused for a passed stage leaves what is shown and its tick.
function toShow(queryClient: QueryClient, state: Heard, heard: DiscoverBatchStatus, at: number) {
    rememberEnded(state, heard);
    const before = heard.batchId ? state.furthest.get(heard.batchId) : undefined;
    if (before && stageOf(heard) < stageOf(before)) {
        return queryClient.getQueryData<DiscoverBatchStatus>(DISCOVER_STATUS_KEY) ?? before;
    }
    if (heard.batchId) state.furthest.set(heard.batchId, heard);
    state.shownAt = Math.max(state.shownAt, at);
    return heard;
}

/** Puts a status just heard (a live event or a reply) in the cache, unless its week has passed that stage. */
export function showDiscoverStatus(queryClient: QueryClient, heard: DiscoverBatchStatus) {
    const state = heardFor(queryClient);
    queryClient.setQueryData(DISCOVER_STATUS_KEY, toShow(queryClient, state, heard, ++state.clock));
}

/** The server took a generate, or answered that one is under way: shown as generating unless a week is running. */
export function showGenerationUnderWay(queryClient: QueryClient) {
    const shown = queryClient.getQueryData<DiscoverBatchStatus>(DISCOVER_STATUS_KEY);
    if (shown?.active) return;
    showDiscoverStatus(queryClient, { active: false, status: null, lastBatchId: shown?.lastBatchId ?? shown?.batchId, generating: true });
}

/** Reads the server's status and answers what to show: what is shown already when it was heard after the read began. */
export async function readDiscoverStatus(queryClient: QueryClient): Promise<DiscoverBatchStatus> {
    const state = heardFor(queryClient);
    const startedAt = ++state.clock;
    const read = await api.getDiscoverBatchStatus();
    const shown = queryClient.getQueryData<DiscoverBatchStatus>(DISCOVER_STATUS_KEY);
    if (shown && state.shownAt > startedAt) {
        rememberEnded(state, read);
        return shown;
    }
    return toShow(queryClient, state, read, startedAt);
}
