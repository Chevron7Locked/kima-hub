/**
 * Retrying a playlist's pending song through Soulseek. Each retry is a download job, so it shows in Activity: it ends
 * completed with the file (and a scan is asked for, which puts the song on the playlist), or failed with the reason.
 * Used by the playlist's retry and retry-all, by a retry of a failed download in Activity and by a playlist import's
 * retry of its unmatched songs. A batch goes through `claimSongs` then `retryPendingSongs`: one song at a time,
 * its job opened only when its turn comes (a long list must not leave later jobs processing for hours), answering which
 * songs had no files and which searches failed. A song claimed by a batch is left out of any other until its turn ends.
 */

import type { DownloadJob, PlaylistPendingTrack } from "@prisma/client";
import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import { config } from "../config";
import { soulseekService } from "./soulseek";
import * as downloadJobs from "./downloads/jobs";
import { requestScan } from "../workers/scanRequest";
import { failureReason } from "./downloads/failureReason";
import { NO_ALBUM } from "./noAlbum";

type Matches = Awaited<ReturnType<typeof soulseekService.searchTrack>>["allMatches"];

const SOULSEEK_UNAVAILABLE = "Soulseek is turned off or not set up";

/**
 * The music folder Soulseek downloads into, or the reason Soulseek cannot fetch anything here. Soulseek's own check
 * covers its off switch and an account set by environment variable.
 */
export async function soulseekTarget(): Promise<{ musicPath: string } | { problem: string }> {
    if (!(await soulseekService.isAvailable())) return { problem: SOULSEEK_UNAVAILABLE };
    return { musicPath: config.music.musicPath };
}

/**
 * The key a retry of this pending song is recorded under: one per song, so a song's running retry never stands in for
 * its album-mates' (a Spotify import puts many songs of one album on a playlist).
 */
export function retryJobTarget(pendingTrack: PlaylistPendingTrack): string {
    return `pendingTrack:${pendingTrack.id}`;
}

function retryJobInput(
    userId: string,
    pendingTrack: PlaylistPendingTrack,
    discoveryBatchId: string | null,
    extra: Record<string, unknown> = {}
): downloadJobs.CreateInput & { targetMbid: string } {
    return {
        userId,
        subject: `${pendingTrack.spotifyArtist} - ${pendingTrack.spotifyTitle}`,
        type: "track",
        targetMbid: retryJobTarget(pendingTrack),
        artistMbid: pendingTrack.artistMbid,
        discoveryBatchId,
        status: "processing",
        metadata: {
            downloadType: "pending-track-retry",
            source: "soulseek",
            playlistId: pendingTrack.playlistId,
            pendingTrackId: pendingTrack.id,
            spotifyArtist: pendingTrack.spotifyArtist,
            spotifyTitle: pendingTrack.spotifyTitle,
            spotifyAlbum: pendingTrack.spotifyAlbum,
            albumMbid: pendingTrack.albumMbid,
            ...(extra as Record<string, never>),
        },
    };
}

/**
 * Opens the retry's job inside the transaction `retryOnce` runs, with the clearing of the failed one. Pass the failed
 * job's Discover batch so the replacement stays in it. A song with a job already running meets the active-track index.
 */
export function createRetryJob(
    userId: string,
    pendingTrack: PlaylistPendingTrack,
    { extra = {}, db, discoveryBatchId = null }: {
        extra?: Record<string, unknown>;
        db?: Parameters<typeof downloadJobs.create>[1];
        discoveryBatchId?: string | null;
    } = {}
) {
    return downloadJobs.create(retryJobInput(userId, pendingTrack, discoveryBatchId, extra), db);
}

/**
 * Opens the retry's job from the playlist, with no failed job to clear: the song's running job when it already has one
 * (another retry, from the playlist or Activity), otherwise a new one. Two retries of one song at once make one job.
 */
export function openRetryJob(userId: string, pendingTrack: PlaylistPendingTrack) {
    return downloadJobs.createOnce(retryJobInput(userId, pendingTrack, null));
}

// Songs a batch has taken and not yet reached have no job row, so this process remembers them. One process runs the API
// and every worker in all three run modes, and across processes `createOnce` still stops a second search.
const queued = new Set<string>();

/**
 * Takes the songs of the list that have no retry running and are in no other batch, for `retryPendingSongs` to run.
 * The count is taken before the run, so a song whose retry starts first is still counted.
 */
export async function claimSongs(userId: string, pendingTracks: PlaylistPendingTrack[]): Promise<PlaylistPendingTrack[]> {
    const taken: PlaylistPendingTrack[] = [];
    for (const pendingTrack of pendingTracks) {
        if (queued.has(pendingTrack.id)) continue;
        const { type, targetMbid } = retryJobInput(userId, pendingTrack, null);
        if (await downloadJobs.findActive({ userId, type, targetMbid })) continue;
        if (queued.has(pendingTrack.id)) continue;
        queued.add(pendingTrack.id);
        taken.push(pendingTrack);
    }
    return taken;
}

async function failRetryJob(jobId: string, error: string): Promise<void> {
    await downloadJobs.fail([{ id: jobId }], error);
}

export const NO_SOURCES = "No matching files found";
/** What a retry's answer carries beside `NO_SOURCES` so a client tells "Soulseek has no files" by code. */
const NO_SOURCES_CODE = "NO_SOURCES";

/**
 * Soulseek's files for the job's pending song. With none, or when the search itself fails, the job is failed with the
 * reason; none returns empty, a failed search throws.
 */
export async function findSources(job: DownloadJob, pendingTrack: PlaylistPendingTrack): Promise<Matches> {
    try {
        const result = await soulseekService.searchTrack(
            pendingTrack.spotifyArtist,
            pendingTrack.spotifyTitle,
            pendingTrack.spotifyAlbum !== NO_ALBUM ? pendingTrack.spotifyAlbum : undefined
        );
        if (result.found && result.allMatches.length > 0) return result.allMatches;
        await failRetryJob(job.id, NO_SOURCES);
        return [];
    } catch (error: any) {
        await failRetryJob(job.id, failureReason(error, "Soulseek")).catch(() => undefined);
        throw error;
    }
}

/**
 * Downloads the best of the files and records the outcome on the job; a finished download asks for a scan of its
 * album (unless `scanSource` is null, the caller then scans), then completes the job. Answers whether the file came.
 * Never throws: a failure is the job's failed state.
 */
export async function downloadSources(
    job: DownloadJob,
    pendingTrack: PlaylistPendingTrack,
    matches: Matches,
    musicPath: string,
    scanSource: string | null
): Promise<boolean> {
    try {
        const result = await soulseekService.downloadBestMatch(
            pendingTrack.spotifyArtist,
            pendingTrack.spotifyTitle,
            // Without an album the song is filed in a folder named after the artist.
            pendingTrack.spotifyAlbum !== NO_ALBUM ? pendingTrack.spotifyAlbum : pendingTrack.spotifyArtist,
            matches,
            musicPath
        );
        if (!result.success) {
            await failRetryJob(job.id, result.error || "Download failed");
            return false;
        }
        // With a scanSource the scan is asked for before the job reads completed, so nobody who sees it completed finds
        // the scan still to come; null leaves the scan to the caller.
        if (scanSource !== null) {
            await requestScan({
                userId: job.userId,
                source: scanSource,
                albumMbid: pendingTrack.albumMbid || undefined,
                artistMbid: pendingTrack.artistMbid || undefined,
                priority: 1,
                removeOnComplete: true,
            }).catch((error) => logger.error(`[Pending retry] Could not queue a scan for job ${job.id}:`, error));
        }
        // A job cancelled while the file downloaded stays cancelled; the file is on disk, so it is scanned anyway.
        const settled = await downloadJobs.complete([job], { filePath: result.filePath });
        if (settled.length === 0) logger.debug(`[Pending retry] Job ${job.id} was settled before its download finished`);
        return true;
    } catch (error: any) {
        logger.error(`[Pending retry] Download of job ${job.id} failed:`, error);
        await failRetryJob(job.id, failureReason(error, "Soulseek")).catch(() => undefined);
        return false;
    }
}

export type PendingRetryOutcome =
    | { started: { sourceCount: number } }
    | { refused: { status: 404 | 502; error: string; code?: string } };

/**
 * Runs one retry of the job's pending song, the job already open: Soulseek must be set up, the search must answer and
 * find files. A refusal has failed the job with its reason; otherwise the download runs in the background.
 */
export async function startPendingRetry(
    job: DownloadJob,
    pendingTrack: PlaylistPendingTrack,
    scanSource: string
): Promise<PendingRetryOutcome> {
    const target = await soulseekTarget();
    if ("problem" in target) {
        await failRetryJob(job.id, target.problem);
        return { refused: { status: 502, error: target.problem } };
    }

    let matches: Matches;
    try {
        matches = await findSources(job, pendingTrack);
    } catch (error: any) {
        // findSources has already failed the job.
        logger.error(`[Retry] Soulseek search for job ${job.id} failed:`, error);
        return { refused: { status: 502, error: failureReason(error, "Soulseek") } };
    }
    if (matches.length === 0) return { refused: { status: 404, error: NO_SOURCES, code: NO_SOURCES_CODE } };

    void downloadSources(job, pendingTrack, matches, target.musicPath, scanSource);
    return { started: { sourceCount: matches.length } };
}

/**
 * Retries the songs `claimSongs` gave, in turn: reads each pending row on its turn (a dismissed one is skipped), opens
 * its job (a song already being retried is left to that job), searches, downloads and settles it. Answers how many it
 * tried and the subjects with no files or a failed search (not thrown). A download asks for a scan of its album; with
 * `scanOnce` the batch asks for one library scan after its last song, if any file came.
 */
export async function retryPendingSongs(
    userId: string,
    claimed: PlaylistPendingTrack[],
    musicPath: string,
    scanSource: string,
    { scanOnce = false }: { scanOnce?: boolean } = {}
): Promise<{ tried: number; nothingFound: string[]; searchFailed: string[] }> {
    const outcome = { tried: 0, nothingFound: [] as string[], searchFailed: [] as string[] };
    let downloaded = 0;
    try {
        for (const taken of claimed) {
            try {
                const pendingTrack = await prisma.playlistPendingTrack.findUnique({ where: { id: taken.id } });
                if (!pendingTrack) continue;
                const opened = await openRetryJob(userId, pendingTrack);
                if ("running" in opened) continue;
                const job = opened.created;
                outcome.tried++;
                try {
                    const matches = await findSources(job, pendingTrack);
                    if (matches.length === 0) outcome.nothingFound.push(job.subject);
                    else if (await downloadSources(job, pendingTrack, matches, musicPath, scanOnce ? null : scanSource)) downloaded++;
                } catch (error) {
                    logger.error(`[Pending retry] Search for job ${job.id} failed:`, error);
                    outcome.searchFailed.push(job.subject);
                }
            } finally {
                queued.delete(taken.id);
            }
        }
    } finally {
        for (const taken of claimed) queued.delete(taken.id);
        // In the finally so files already downloaded are scanned even when a database error stops the batch.
        if (scanOnce && downloaded > 0) {
            await requestScan({ userId, source: scanSource, priority: 1, removeOnComplete: true }).catch((error) =>
                logger.error("[Pending retry] Could not queue a scan for the batch:", error)
            );
        }
    }
    return outcome;
}
