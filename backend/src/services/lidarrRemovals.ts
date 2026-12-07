/**
 * The one place Kima removes a download from Lidarr's queue or marks one failed. Each grab of a download id is
 * handled at most once. Imports nothing that settles jobs, so the download manager and the queue
 * sweep (`lidarrFailures.ts`) can both use it.
 */

import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { lidarrService, noteNoAnswer, type LidarrRun } from "./lidarr";

/** How long Lidarr's queue may take to list a download it just grabbed: Lidarr 3.1.6 rebuilds the queue it answers
 * about 5 s after a grab and on its 1-minute refresh, so until then a grab missing from the queue may be running. */
export const GRAB_LISTED_WITHIN_MS = 60_000;

/** Records that this caller handles the download; false when another already does. */
async function claimDownload(downloadId: string, reason: string): Promise<boolean> {
    const claim = await prisma.handledDownload.createMany({
        data: [{ downloadId, reason }],
        skipDuplicates: true,
    });
    return claim.count > 0;
}

/** Lets another caller handle the download: this caller's removal failed, or the claim was for an earlier grab. */
async function releaseClaim(downloadId: string): Promise<void> {
    await prisma.handledDownload.deleteMany({ where: { downloadId } });
}

/**
 * A job took a download Lidarr grabbed or lists: a removal under the same id made before `before` was of an earlier
 * grab (a torrent's id is its hash, so grabbing one release again reuses it) and no longer stands for this one.
 */
export async function forgetEarlierRemoval(downloadId: string, before: Date): Promise<void> {
    await prisma.handledDownload.deleteMany({ where: { downloadId, createdAt: { lt: before } } });
}

/** Of these downloads, the ids Kima removed at or after `since`. */
export async function removedSince(downloadIds: string[], since: Date): Promise<Set<string>> {
    if (downloadIds.length === 0) return new Set();
    const claims = await prisma.handledDownload.findMany({
        where: { downloadId: { in: downloadIds }, createdAt: { gte: since } },
        select: { downloadId: true },
    });
    return new Set(claims.map((c) => c.downloadId));
}

/**
 * Tells Lidarr a download it grabbed for one album and already imported failed, once per download, as its own "mark as
 * failed" does. False for a bundle or a download Lidarr has no grab for. Lidarr's error is passed on so it is retried.
 */
export async function failImportedDownload(downloadId: string, reason: string): Promise<boolean> {
    if (!(await claimDownload(downloadId, reason))) return false;
    try {
        if (await lidarrService.markDownloadFailed(downloadId)) return true;
    } catch (error) {
        await releaseClaim(downloadId);
        throw error;
    }
    await releaseClaim(downloadId);
    return false;
}

type RemovalOptions = {
    searchAgain: boolean;
    blocklist?: boolean;
    item?: { id: number; title?: string };
    removeFromClient?: boolean;
    // Lidarr may not list the download yet, so its absence from the queue does not count as removed.
    mayBeUnlisted?: boolean;
    // The run this removal belongs to: an ask of it that gets no answer silences the run, which then asks no more.
    run?: LidarrRun;
};

/**
 * Removes a download from Lidarr, blocklisting its release unless told not to; with searchAgain Lidarr looks for
 * another. True when it has left the queue (it was not there counts); false when another caller holds its claim or
 * Lidarr could not be reached or refused.
 */
export async function removeFailedDownload(downloadId: string, reason: string, opts: RemovalOptions): Promise<boolean> {
    return (await removeDownload(downloadId, reason, opts)) === "removed";
}

/**
 * Lidarr drops the download from its queue with no blocklist or new search. True once it has left the queue: one
 * another caller claimed counts only when gone, since that caller's removal can still fail. One never seen in the
 * queue counts as gone only once its grab (`grabbedAt`, when known) is `GRAB_LISTED_WITHIN_MS` old. A fault reading
 * Lidarr's queue is passed on. Once `run` is silent, Lidarr is not asked and the download counts as still held.
 */
export async function letGoOfDownload(
    downloadId: string,
    reason: string,
    grabbedAt?: Date | null,
    run?: LidarrRun
): Promise<boolean> {
    if (run?.silent) return false;
    const grabAge = grabbedAt ? Date.now() - grabbedAt.getTime() : Infinity;
    const mayBeUnlisted = grabAge < GRAB_LISTED_WITHIN_MS;
    const answer = await removeDownload(downloadId, reason, { searchAgain: false, blocklist: false, mayBeUnlisted, run });
    if (answer !== "claimed") return answer === "removed";
    return !mayBeUnlisted && !(await lidarrService.getQueueItems()).some((q) => q.downloadId === downloadId);
}

/**
 * `removeFailedDownload`, telling apart why a download was not removed: "claimed" when another caller handles it,
 * "failed" when Lidarr could not be reached or refused and still holds it.
 */
async function removeDownload(
    downloadId: string,
    reason: string,
    opts: RemovalOptions
): Promise<"removed" | "claimed" | "failed"> {
    if (!(await claimDownload(downloadId, reason))) return "claimed";

    const stillQueued = async () => (await lidarrService.getQueueItems()).find((q) => q.downloadId === downloadId);
    let removed = false;
    let seenListed = false;
    try {
        const target = opts.item ?? (await stillQueued());
        seenListed = !!target;
        if (target) {
            removed = await lidarrService.removeQueueItem(target, {
                blocklist: opts.blocklist ?? true,
                skipRedownload: !opts.searchAgain,
                ...(opts.removeFromClient === false ? { removeFromClient: false } : {}),
                run: opts.run,
            });
        }
    } catch (error: any) {
        noteNoAnswer(error, opts.run);
        logger.warn(`[LIDARR] Could not remove download ${downloadId}: ${error.message}`);
    }
    // Lidarr can remove the download and the reply still go missing; the claim stays when the download has left the
    // queue, so its report of this removal is never counted as a new failure. A run silenced by the queue read itself
    // does not ask again; one silenced by the removal asks the queue once, which answers while only writes hang.
    if (!removed && (!opts.run?.silent || seenListed) && (seenListed || !opts.mayBeUnlisted)) {
        removed = await stillQueued().then(
            (item) => !item,
            (error) => {
                noteNoAnswer(error, opts.run);
                logger.debug(`[LIDARR] Could not read the queue to see whether download ${downloadId} left it: ${error?.message ?? error}`);
                return false;
            }
        );
    }
    if (!removed) {
        await releaseClaim(downloadId);
    }
    return removed ? "removed" : "failed";
}
