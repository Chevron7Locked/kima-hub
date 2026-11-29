/**
 * Album downloads with automatic retry, blocklisting and completion tracking. Holds no
 * in-memory state: the database is the single source of truth, so it survives restarts.
 */

import { logger } from "../utils/logger";
import { retryOnConflict } from "../utils/dbConflict";
import { prisma } from "../utils/db";
import { Prisma, PrismaClient, type DownloadJob } from "@prisma/client";
import { lidarrService, AcquisitionError, AcquisitionErrorType, lidarrFailureLabel, albumComplete, downloadProgress, markWatchedAlbum, watchedAlbumOf, type ReconciliationSnapshot } from "./lidarr";
import { musicBrainzService } from "./musicbrainz";
import { getSystemSettings } from "../utils/systemSettings";
import * as downloadJobs from "./downloads/jobs";
import { failureReason } from "./downloads/failureReason";
import { requestScan } from "../workers/scanRequest";
import { config } from "../config";
import { removeSongFiles } from "./library/songFiles";
import * as crypto from "crypto";
import { activeDownloads } from "../utils/metrics";
import { sourcePauseController } from "./sourcePauseController";
import { isRateLimited } from "./enrichmentErrorCodeClassifier";
import { failureCause } from "../utils/outcome";
import { ensureDiscoverTag } from "./discovery/lidarrRemoval";
import { failImportedDownload, removeFailedDownload } from "./lidarrRemovals";
import type { LidarrQueueItem } from "../types/lidarr";

type CompletableJob = {
    id: string;
    userId: string;
    subject: string;
    metadata: Prisma.JsonValue;
    discoveryBatchId: string | null;
};

/** A transaction that conflicts with another is run again, up to this many runs in all. */
const TRANSACTION_RUNS = 3;

const LIDARR_RETRY_DELAYS_MS = [5_000, 20_000];

type TransactionClient = Omit<
    PrismaClient,
    "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;

/** Fails the jobs through the download-jobs module and counts the ones it settled. */
async function failCount(
    jobs: { id: string }[],
    error: string,
    patch: Record<string, unknown> = {}
): Promise<number> {
    return (await downloadJobs.fail(jobs, error, patch)).length;
}

function generateCorrelationId(): string {
    return crypto.randomUUID();
}

/** Why a start that found its job settled or removed answers failure. */
export const JOB_GONE = "The download was cancelled or removed while it was starting";

/** What Activity shows for a Lidarr search that grabbed no release. */
const NO_RELEASES_LABEL = lidarrFailureLabel(AcquisitionErrorType.NO_RELEASES_AVAILABLE);

/** Whether Soulseek can carry on an album job Lidarr gave up on: it names its album and Soulseek has not tried it. */
function soulseekCanTake(job: DownloadJob): boolean {
    const album = downloadJobs.albumRequestOf(job);
    return job.type === "album" && !!album.mbid && !!album.artistName && !!album.albumTitle && !(job.metadata as any)?.soulseekAttempts;
}

/** Whether a job wants the album a Lidarr event names: by its MusicBrainz id or its Lidarr album id. */
function wantsAlbum(
    job: { targetMbid: string | null; lidarrAlbumId: number | null; metadata: Prisma.JsonValue },
    album: { albumMbid?: string; lidarrAlbumId?: number }
): boolean {
    const meta = (job.metadata as any) ?? {};
    const mbidMatch = !!album.albumMbid && (job.targetMbid === album.albumMbid || meta.lidarrMbid === album.albumMbid);
    const idMatch = !!album.lidarrAlbumId && job.lidarrAlbumId === album.lidarrAlbumId;
    return mbidMatch || idMatch;
}

/** What a download that `startDownload` took became. */
export type StartOutcome = "started" | "held" | "alreadyOwned";

/**
 * Soulseek's side of the fallback for an album Lidarr gave up on, registered at start by `connectJobOwners`. This
 * module imports no acquisition code: Soulseek is reached only through what was registered.
 */
export interface LidarrFallback {
    /** Whether Soulseek follows Lidarr in the source order today. */
    soulseekFollows(): Promise<boolean>;
    /** Soulseek carries on a job `downloadJobs.fallBack` claimed, settling it itself. */
    carryOn(job: DownloadJob, lidarr: { reason: string; statusText?: string }): Promise<unknown>;
}

class SimpleDownloadManager {
    private readonly PENDING_TIMEOUT_MS = 10 * 60 * 1000;
    // After Lidarr's last search for an album, how long a job waits for a download to appear.
    private readonly GRAB_WAIT_MS = 15 * 60 * 1000;
    private readonly QUEUE_MISSING_CYCLES = 3;
    private lidarrFallback: LidarrFallback | undefined;

    /** Registers the Soulseek fallback in place of any earlier one. Returns a remover. */
    onLidarrGaveUp(fallback: LidarrFallback): () => void {
        this.lidarrFallback = fallback;
        return () => {
            if (this.lidarrFallback === fallback) this.lidarrFallback = undefined;
        };
    }

    private async updateActiveDownloadsMetric(): Promise<void> {
        try {
            const [lidarrCount, soulseekCount] = await Promise.all([
                prisma.downloadJob.count({
                    where: {
                        status: 'processing',
                        metadata: { path: ['currentSource'], equals: 'lidarr' },
                    },
                }),
                prisma.downloadJob.count({
                    where: {
                        status: 'processing',
                        metadata: { path: ['currentSource'], equals: 'soulseek' },
                    },
                }),
            ]);

            activeDownloads.set({ source: 'lidarr' }, lidarrCount);
            activeDownloads.set({ source: 'soulseek' }, soulseekCount);
        } catch (error) {
            logger.error('Failed to update active downloads metric:', error);
        }
    }

    /**
     * Runs a transaction at least once, and again after a conflict with another transaction, up to three runs in all,
     * each retry after a short random wait. A conflict on the last run is thrown as it came.
     */
    private async withTransaction<T>(
        operation: (tx: TransactionClient) => Promise<T>,
        options?: { logPrefix?: string }
    ): Promise<T> {
        const logPrefix = options?.logPrefix ?? "[TX]";

        return retryOnConflict(
            () =>
                prisma.$transaction(operation, {
                    isolationLevel:
                        Prisma.TransactionIsolationLevel.Serializable,
                    maxWait: 5000,
                    timeout: 10000,
                }),
            {
                runs: TRANSACTION_RUNS,
                onLostRun: ({ run, runs, waitMs }) =>
                    logger.debug(
                        `${logPrefix} Transaction conflict, run ${run}/${runs} lost, again after ${Math.round(waitMs)}ms`
                    ),
            }
        );
    }

    /**
     * Starts a download: Lidarr started (or joined another job's download), the job is held until Lidarr is back, or
     * the album is owned. `isDiscovery` tags the artist for cleanup; `leaveJobOpen` keeps a failed start open for the
     * next source; `partialFiles` go on started or owned and stay with a held job. With `soulseekNext` an unreachable
     * Lidarr fails rather than holds. An album Lidarr was set watching before a failure is let go.
     */
    async startDownload(
        jobId: string,
        artistName: string,
        albumTitle: string,
        albumMbid: string,
        isDiscovery: boolean = false,
        {
            leaveJobOpen = false,
            partialFiles = [],
            soulseekNext = false,
        }: { leaveJobOpen?: boolean; partialFiles?: string[]; soulseekNext?: boolean } = {}
    ): Promise<{
        success: boolean;
        outcome?: StartOutcome;
        correlationId?: string;
        error?: string;
        errorType?: AcquisitionErrorType;
        isRecoverable?: boolean;
    }> {
        logger.debug(`\nStarting download: ${artistName} - ${albumTitle}${isDiscovery ? " (discovery)" : ""}`);

        const correlationId = generateCorrelationId();

        try {
            const joined = await this.joinActiveDownload(jobId, correlationId, albumMbid, artistName, albumTitle);
            if (joined === "joined") {
                await this.removePartialFiles(jobId, partialFiles);
                return { success: true, outcome: "started", correlationId };
            }
            if (joined === "jobGone") return { success: false, error: JOB_GONE };

            const musicPath = config.music.musicPath;

            // MusicBrainz answers a merged album's old id with the album it became,
            // so Lidarr is asked for the id it knows.
            let artistMbid: string | undefined;
            let lidarrMbid = albumMbid;
            const rgOutcome = await musicBrainzService.getReleaseGroup(albumMbid);
            if (rgOutcome.kind === "answered") {
                artistMbid = rgOutcome.value?.["artist-credit"]?.[0]?.artist?.id;
                if (rgOutcome.value?.id && rgOutcome.value.id !== albumMbid) {
                    lidarrMbid = rgOutcome.value.id;
                    logger.debug(`   ${albumMbid} was merged into ${lidarrMbid}`);
                }
                if (artistMbid) await downloadJobs.noteArtist(jobId, artistMbid);
            } else if (rgOutcome.kind === "absent") {
                logger.warn(`   Release group ${albumMbid} is not on MusicBrainz`);
            } else {
                logger.error(`   Artist-MBID lookup ${rgOutcome.kind}: ${failureCause(rgOutcome)}`);
            }

            const { album, searchCommandId } = await this.addAlbumToLidarr(
                lidarrMbid,
                artistName,
                albumTitle,
                musicPath,
                artistMbid,
                isDiscovery ? { restoreTag: ensureDiscoverTag } : undefined
            );

            const started = await downloadJobs.start(jobId, {
                correlationId,
                lidarrAlbumId: album.id,
                artistMbid,
                metadata: {
                    albumTitle,
                    artistName,
                    artistMbid,
                    albumMbid,
                    lidarrMbid: album.foreignAlbumId,
                    currentSource: "lidarr",
                    statusText: searchCommandId ? "Searching" : `${downloadJobs.SOURCE_LABEL.lidarr} #1`,
                    searchCommandId: searchCommandId ?? null,
                },
            }).catch(async (error) => {
                // No job follows the album Lidarr took, so it gets a cancel's cleanup.
                await this.releaseAlbum(album.id, [albumMbid], [jobId]);
                throw error;
            });

            if (!started) {
                // The job was cancelled or removed while Lidarr added its album: the album gets a cancel's cleanup.
                await this.releaseAlbum(album.id, [albumMbid]);
                return { success: false, error: JOB_GONE };
            }
            await this.removePartialFiles(jobId, partialFiles);
            this.updateActiveDownloadsMetric().catch(() => {});
            return { success: true, outcome: "started", correlationId };
        } catch (error: any) {
            const errorType = error instanceof AcquisitionError ? error.type : undefined;
            const isRecoverable = error instanceof AcquisitionError ? error.isRecoverable : undefined;
            const reason: string = error instanceof Error ? error.message : String(error);

            // A job cancelled or removed meanwhile stops here, whatever Lidarr answered: nothing is written for it,
            // and an album Lidarr was set watching before it failed gets a cancel's cleanup.
            const job = await prisma.downloadJob.findUnique({ where: { id: jobId } });
            if (!job || !downloadJobs.isActive(job.status)) return this.gone(error, albumMbid);

            if (errorType === AcquisitionErrorType.ALREADY_OWNED) {
                const owned = await this.completeAlreadyOwned(job, reason);
                if (!owned) return { success: false, error: JOB_GONE };
                await this.removePartialFiles(jobId, partialFiles);
                return { success: true, outcome: "alreadyOwned" };
            }

            if (errorType === AcquisitionErrorType.LIDARR_UNAVAILABLE && !soulseekNext) {
                const held = await this.holdForLidarr(job, artistName, albumTitle, reason, partialFiles);
                return held ? { success: true, outcome: "held" } : this.gone(error, albumMbid);
            }

            logger.error(`   Failed to start download:`, reason);
            // Lidarr may have taken the album before failing: it is let go.
            const watched = watchedAlbumOf(error);
            if (watched !== undefined) await this.releaseAlbum(watched, [albumMbid], [jobId]);
            const message = failureReason(error, "Lidarr");
            if (!leaveJobOpen) {
                await downloadJobs.fail([job], message, { statusText: lidarrFailureLabel(errorType) });
            }
            return { success: false, error: message, errorType, isRecoverable };
        }
    }

    /**
     * Retries twice when Lidarr is down or locked, unless it is paused; null from addAlbum means it did not take the
     * album.
     */
    private async addAlbumToLidarr(
        ...args: Parameters<typeof lidarrService.addAlbum>
    ): Promise<NonNullable<Awaited<ReturnType<typeof lidarrService.addAlbum>>>> {
        let watched: number | undefined;
        for (let attempt = 0; ; attempt++) {
            try {
                const album = await lidarrService.addAlbum(...args);
                if (!album) {
                    throw new AcquisitionError(
                        "Lidarr did not add the album",
                        AcquisitionErrorType.ALBUM_NOT_FOUND
                    );
                }
                return album;
            } catch (error) {
                // An album an earlier try set watching stays named on a later try's error.
                watched = watchedAlbumOf(error) ?? watched;
                markWatchedAlbum(error, watched);
                const unavailable =
                    error instanceof AcquisitionError &&
                    error.type === AcquisitionErrorType.LIDARR_UNAVAILABLE;
                if (
                    !unavailable ||
                    attempt >= LIDARR_RETRY_DELAYS_MS.length ||
                    (await sourcePauseController.isPaused("lidarr"))
                ) {
                    throw error;
                }
                const delayMs = LIDARR_RETRY_DELAYS_MS[attempt];
                logger.warn(`   ${error.message}; retrying in ${delayMs / 1000}s`);
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    }

    /** Lidarr is down or unhealthy: the job waits as pending until the health monitor resumes it. False if settled. */
    private async holdForLidarr(
        job: { id: string },
        artistName: string,
        albumTitle: string,
        reason: string,
        partialFiles: string[]
    ): Promise<boolean> {
        logger.warn(`   ${reason}; waiting for Lidarr`);
        const patch = { artistName, albumTitle, ...(partialFiles.length > 0 && { partialFiles }) };
        return (await downloadJobs.hold([job], patch)).length > 0;
    }

    /**
     * A short Soulseek attempt's songs go once the whole album is coming (songs a scan already stored read missing at
     * once). The job's record keeps only the songs a failure left, for the next try. A failure is logged and never
     * changes what the start answers.
     */
    private async removePartialFiles(jobId: string, files: string[]): Promise<void> {
        if (files.length === 0) return;
        try {
            const { failed } = await removeSongFiles(files);
            await downloadJobs.mergeMetadata(jobId, { partialFiles: failed.length > 0 ? failed : null });
        } catch (error: any) {
            logger.warn(`   Could not remove a short Soulseek attempt's songs: ${error?.message ?? error}`);
        }
    }

    /**
     * Starts every download held while Lidarr was unavailable, stopping when one is held again. Returns how many
     * Lidarr started or already owned.
     */
    async resumeHeldDownloads(): Promise<number> {
        const held = await downloadJobs.findHeld();
        let resumed = 0;
        for (const job of held) {
            if (await sourcePauseController.isPaused("lidarr")) break;
            const [claimed] = await downloadJobs.resume([job]);
            if (!claimed) continue;
            const metadata = claimed.metadata as any;
            const result = await this.startDownload(
                job.id,
                metadata.artistName,
                metadata.albumTitle,
                job.targetMbid!,
                !!job.discoveryBatchId,
                { partialFiles: Array.isArray(metadata.partialFiles) ? metadata.partialFiles : [] }
            );
            if (result.outcome === "held") break;
            if (result.success) resumed++;
        }
        if (resumed > 0) logger.info(`[LIDARR] Resumed ${resumed} download(s) held while Lidarr was unavailable`);
        return resumed;
    }

    /** Lidarr already has this album at or above the wanted quality: the job is done. False if it had settled. */
    private async completeAlreadyOwned(job: CompletableJob, reason: string): Promise<boolean> {
        const done = await downloadJobs.complete([job], { statusText: "Already in library", alreadyOwnedReason: reason });
        if (done.length > 0) logger.debug(`   ${reason} - job ${job.id} complete`);
        return done.length > 0;
    }

    /**
     * Another job already has Lidarr fetching this album, so this one takes the same download instead of starting a
     * second search, which Lidarr would turn away because the album is already in its queue. "jobGone" means this
     * job was settled or removed first; "none" means no download to join.
     */
    private async joinActiveDownload(
        jobId: string,
        correlationId: string,
        albumMbid: string,
        artistName: string,
        albumTitle: string
    ): Promise<"joined" | "jobGone" | "none"> {
        const active = await prisma.downloadJob.findFirst({
            where: { id: { not: jobId }, targetMbid: albumMbid, status: "processing", lidarrAlbumId: { not: null } },
            select: { lidarrAlbumId: true, lidarrRef: true, artistMbid: true, metadata: true },
        });
        if (!active) return "none";

        const activeMeta = (active.metadata as any) ?? {};
        const started = await downloadJobs.start(jobId, {
            correlationId,
            lidarrAlbumId: active.lidarrAlbumId,
            lidarrRef: active.lidarrRef,
            artistMbid: active.artistMbid,
            metadata: {
                albumTitle,
                artistName,
                albumMbid,
                lidarrMbid: activeMeta.lidarrMbid,
                downloadId: active.lidarrRef ?? undefined,
                searchCommandId: activeMeta.searchCommandId,
                currentSource: "lidarr",
                statusText: activeMeta.statusText ?? `${downloadJobs.SOURCE_LABEL.lidarr} #1`,
            },
        });
        if (!started) return "jobGone";
        logger.debug(`   Joined the download already running for ${albumMbid}`);
        return "joined";
    }

    /**
     * The jobs a Lidarr event about an album belongs to: those carrying its MusicBrainz id or Lidarr album id, less
     * those Soulseek is downloading. Several users can each have a job on one album.
     */
    private jobsForAlbum<J extends { targetMbid: string | null; lidarrAlbumId: number | null; metadata: Prisma.JsonValue }>(
        jobs: J[],
        album: { albumMbid?: string; lidarrAlbumId?: number }
    ): J[] {
        return jobs.filter((j) => !downloadJobs.isCarriedBySoulseek(j) && wantsAlbum(j, album));
    }

    /**
     * Lidarr grabbed a release: every job waiting for that album takes the
     * download. A grab no job asked for is Lidarr's own and stays untracked.
     */
    async onDownloadGrabbed(
        downloadId: string,
        albumMbid: string,
        albumTitle: string,
        artistName: string,
        lidarrAlbumId: number,
        opts?: { bundle?: boolean }
    ): Promise<{ matched: boolean; jobId?: string }> {
        logger.debug(`[DOWNLOAD] Grabbed: ${artistName} - ${albumTitle} (${downloadId})`);

        const waiting = await prisma.downloadJob.findMany({
            where: { status: { in: downloadJobs.ACTIVE_STATUSES }, lidarrRef: null },
            orderBy: { createdAt: "asc" },
        });
        const jobs = this.jobsForAlbum(waiting, { albumMbid, lidarrAlbumId });
        const taken = await downloadJobs.grab(jobs, {
            downloadId,
            lidarrAlbumId,
            albumMbid,
            bundle: !!opts?.bundle,
        });
        if (taken.length === 0) {
            // A bundle's other albums, this grab replayed, or a grab that raced another: already linked.
            const tracked = await prisma.downloadJob.findFirst({
                where: { metadata: { path: ["downloadId"], equals: downloadId } },
                select: { id: true },
            });
            if (tracked) return { matched: true, jobId: tracked.id };
            logger.debug(`   No job asked for this album; Lidarr grabbed it on its own`);
            return { matched: false };
        }
        logger.debug(`   ${taken.length} job(s) took the download`);
        const first = jobs.find((j) => taken.some((t) => t.id === j.id))!;
        return { matched: true, jobId: first.id };
    }

    /**
     * Lidarr imported a download: every job waiting for that album completes,
     * and each job's user and batch are told.
     */
    async onDownloadComplete(
        downloadId: string,
        albumMbid?: string,
        lidarrAlbumId?: number,
        albumTitle?: string,
        filesImported?: number,
        /** Why no files came, when Lidarr said; otherwise the message says none came. */
        noFilesReason?: string
    ): Promise<{
        jobId?: string;
        batchId?: string;
        downloadBatchId?: string;
        spotifyImportJobId?: string;
    }> {
        logger.debug(`[COMPLETE] Download completed: ${downloadId}`);

        // Lidarr's webhook comes for an album that got files, but its history records the download
        // against every album the release was grabbed for. Each album is decided by its own import
        // record and arrives only when Lidarr holds all its tracks: an incomplete one waits, as
        // Lidarr parks it; one with no files is a failed release. Lidarr's error propagates.
        const whole = lidarrAlbumId ? await lidarrService.albumWhole(lidarrAlbumId) : true;

        const empty: Awaited<ReturnType<typeof prisma.downloadJob.findMany>> = [];
        const partial: typeof empty = [];
        const thisAlbum = [
            ...(lidarrAlbumId ? [{ lidarrAlbumId }] : []),
            ...(albumMbid ? [{ targetMbid: albumMbid }] : []),
        ];
        const jobs = await this.withTransaction(
            async (tx) => {
                empty.length = 0;
                partial.length = 0;
                const done = await tx.downloadJob.findFirst({
                    where: {
                        metadata: { path: ["downloadId"], equals: downloadId },
                        status: "completed",
                        ...(thisAlbum.length > 0 && { OR: thisAlbum }),
                    },
                });
                if (done) return { replayed: [done], matched: [] };

                const active = await tx.downloadJob.findMany({
                    where: { status: { in: downloadJobs.ACTIVE_STATUSES } },
                    orderBy: { createdAt: "asc" },
                });
                const byDownload = active.filter(
                    (j) => j.lidarrRef === downloadId || (j.metadata as any)?.previousDownloadIds?.includes(downloadId)
                );
                // Lidarr goes by the files: a download can go in as another album
                // than the one it was grabbed for, whose own record then says so.
                const imported = (j: (typeof active)[number]) =>
                    (!lidarrAlbumId && !albumMbid) || this.jobsForAlbum([j], { albumMbid, lidarrAlbumId }).length > 0;
                if (!whole) {
                    (filesImported === 0 ? empty : partial).push(...byDownload.filter(imported));
                    return { replayed: [], matched: [] };
                }
                const albumIds = new Set(
                    [lidarrAlbumId, ...byDownload.filter(imported).map((j) => j.lidarrAlbumId)].filter((id): id is number => !!id)
                );
                const matched = [
                    ...new Set([
                        ...byDownload.filter(imported),
                        ...active.filter((j) => j.lidarrAlbumId !== null && albumIds.has(j.lidarrAlbumId)),
                        // A job Soulseek is downloading the album for completes too: its download stops.
                        ...active.filter((j) => wantsAlbum(j, { albumMbid })),
                    ]),
                ];
                if (matched.length === 0) {
                    logger.debug(`   No job wanted the album it imported as`);
                }
                return { replayed: [], matched };
            },
            { logPrefix: "[COMPLETE-TX]" }
        );

        if (empty.length > 0) {
            await this.onFailedRelease(
                empty,
                downloadId,
                noFilesReason ?? `Lidarr found no tracks of "${albumTitle ?? "the album"}" in the download`
            );
        }
        if (partial.length > 0) {
            // Lidarr is done with the download; the job now waits for the album's
            // missing tracks, and completes when Lidarr holds it whole.
            for (const job of partial) await downloadJobs.releaseDownload(job.id, downloadId);
            await this.onImportParked(downloadId, "Tracks missing", partial.map((j) => j.id));
        }

        const completed = await downloadJobs.complete(jobs.matched);
        logger.debug(`   ${completed.length} job(s) marked complete`);

        // A job another path completed first (a webhook replay, the reconciler) is still
        // this download's job: the caller scans for its user, as it does for a replay.
        const settledElsewhere =
            completed.length === 0 && jobs.matched.length > 0
                ? await prisma.downloadJob.findFirst({
                      where: { id: { in: jobs.matched.map((j) => j.id) }, status: "completed" },
                      orderBy: { createdAt: "asc" },
                  })
                : null;
        const first = jobs.replayed[0] ?? completed[0] ?? settledElsewhere;
        if (!first) return {};
        const meta = first.metadata as any;
        return {
            jobId: first.id,
            batchId: first.discoveryBatchId || undefined,
            downloadBatchId: meta?.batchId,
            spotifyImportJobId: meta?.spotifyImportJobId,
        };
    }

    // A download Lidarr imported brought none of the jobs' album. With junk removal off the jobs fail saying so. With
    // it on, a single-album release is marked failed in Lidarr (blocklisted; a bundle is left alone) and each album
    // under its retry limit is searched again; one at the limit is not, because Lidarr's album search ignores
    // monitoring.
    private async onFailedRelease(
        jobs: { id: string; userId: string; subject: string; discoveryBatchId: string | null; metadata: Prisma.JsonValue; lidarrAlbumId: number | null }[],
        downloadId: string,
        reason: string
    ): Promise<void> {
        logger.debug(`[COMPLETE] ${downloadId}: ${reason}`);
        if (!((await getSystemSettings())?.lidarrRemoveJunk ?? true)) {
            await this.lidarrGaveUp(await prisma.downloadJob.findMany({ where: { id: { in: jobs.map((j) => j.id) } } }), reason);
            return;
        }
        const { retryingAlbumIds } = await this.onImportFailed(downloadId, reason, undefined, jobs.map((j) => j.id));
        if (retryingAlbumIds.length === 0) return;
        await failImportedDownload(downloadId, reason);
        for (const albumId of retryingAlbumIds) {
            const searchCommandId = await lidarrService.startAlbumSearch(albumId);
            for (const job of jobs.filter((j) => j.lidarrAlbumId === albumId)) {
                await downloadJobs.mergeMetadata(job.id, { searchCommandId });
            }
        }
    }

    /**
     * Counts a failed download once against every job on its album, ignoring Lidarr's report of a removal Kima made.
     * Lidarr searches again while any job is under its user's retry limit; one at its limit moves on or fails.
     */
    async onImportFailed(
        downloadId: string,
        reason: string,
        albumMbid?: string,
        onlyJobs?: string[]
    ): Promise<{ jobId?: string; searchAgain: boolean; retryingAlbumIds: number[] }> {
        logger.debug(`[RETRY] Download failed: ${downloadId} (${reason})`);

        if (isRateLimited({ message: reason })) {
            await sourcePauseController.handleRateLimit("lidarr", { message: reason });
            return { searchAgain: false, retryingAlbumIds: [] };
        }

        // Lidarr's report of a download Kima itself removed or marked failed is not
        // counted; Kima's own finding about some of a download's albums is.
        if (!onlyJobs && (await prisma.handledDownload.findUnique({ where: { downloadId } }))) {
            logger.debug(`   Kima removed this download itself, not counting it`);
            return { searchAgain: false, retryingAlbumIds: [] };
        }

        const counted = await this.withTransaction(
            async (tx) => {
                const jobs = await tx.downloadJob.findMany({
                    where: {
                        status: "processing",
                        ...(onlyJobs && { id: { in: onlyJobs } }),
                        OR: [
                            { lidarrRef: downloadId },
                            { metadata: { path: ["previousDownloadIds"], array_contains: [downloadId] } },
                        ],
                    },
                    orderBy: { createdAt: "asc" },
                });
                if (jobs.length === 0 && albumMbid) {
                    const waiting = await tx.downloadJob.findMany({
                        where: { status: "processing", targetMbid: albumMbid, lidarrRef: null },
                        orderBy: { createdAt: "asc" },
                    });
                    jobs.push(...waiting);
                }

                const albumIds = [
                    ...new Set(
                        jobs.filter((j) => j.lidarrRef === downloadId).map((j) => j.lidarrAlbumId).filter((id): id is number => !!id)
                    ),
                ];
                if (albumIds.length > 0) {
                    jobs.push(
                        ...(await tx.downloadJob.findMany({
                            where: {
                                status: "processing",
                                lidarrAlbumId: { in: albumIds },
                                lidarrRef: null,
                                id: { notIn: jobs.map((j) => j.id) },
                            },
                            orderBy: { createdAt: "asc" },
                        }))
                    );
                }

                const results = [];
                // A job Soulseek carries on has left Lidarr: a report about its album's download is not its own.
                for (const job of jobs.filter((j) => !downloadJobs.isCarriedBySoulseek(j))) {
                    const release = await downloadJobs.countFailedRelease(job, { downloadId, reason }, tx);
                    if (release) results.push({ job, metadata: release.metadata, exhausted: release.exhausted });
                }
                return results;
            },
            { logPrefix: "[FAIL-TX]" }
        );

        if (counted.length === 0) return { searchAgain: false, retryingAlbumIds: [] };
        const searchAgain = counted.some((c) => !c.exhausted);

        if (!searchAgain) {
            const albumIds = new Set(counted.map((c) => c.job.lidarrAlbumId).filter((id): id is number => !!id));
            for (const id of albumIds) await lidarrService.unmonitorAlbum(id);
        }
        const exhausted = counted.filter((c) => c.exhausted).map(({ job, metadata }) => ({ ...job, metadata }));
        for (const job of exhausted) {
            logger.debug(`[RETRY] ${job.subject}: retry limit reached after ${job.attempts} releases`);
            if (await this.completeFromDuplicate(job)) continue;
            await this.lidarrGaveUp([job], `Every release failed: ${reason}`);
        }
        const retryingAlbumIds = [
            ...new Set(counted.filter((c) => !c.exhausted).map((c) => c.job.lidarrAlbumId).filter((id): id is number => !!id)),
        ];
        return { jobId: counted[0].job.id, searchAgain, retryingAlbumIds };
    }

    /**
     * Lidarr parked a download for a person (tracks missing, or junk left to the user's own setup) or imported only
     * part of an album: the job waits until the album is whole or a new grab carries on. The user is told once.
     */
    async onImportParked(downloadId: string, reason: string, onlyJobs?: string[]): Promise<number> {
        const jobs = await prisma.downloadJob.findMany({
            where: { status: "processing", ...(onlyJobs ? { id: { in: onlyJobs } } : { lidarrRef: downloadId }) },
        });
        return (await downloadJobs.park(jobs, reason)).length;
    }

    /** The user cancelled these jobs: Lidarr lets go of the running ones. The caller deletes the rows. */
    async cancelJobs(jobs: downloadJobs.CancellableJob[]): Promise<void> {
        await this.letLidarrGo(jobs.filter((j) => downloadJobs.isActive(j.status)), "Cancelled");
    }

    // A job's download leaves Lidarr's queue without a blocklist or new search unless another active job shares it or
    // wants its album (even one with no download yet), and an album no other active job wants is unmonitored.
    private async letLidarrGo(active: Omit<downloadJobs.CancellableJob, "status">[], removalReason: string): Promise<void> {
        const letGo = active.map((j) => j.id);

        // Each ref and album is handled on its own: one that fails is logged and the rest still go.
        // Another job (another user's, or one with no download yet) can share the download or its album; it keeps them.
        for (const ref of new Set(active.map((j) => j.lidarrRef).filter((r): r is string => !!r))) {
            try {
                const albumIds = [...new Set(active.filter((j) => j.lidarrRef === ref).map((j) => j.lidarrAlbumId).filter((id): id is number => !!id))];
                const wanted = await this.stillWanted(letGo, { OR: [{ lidarrRef: ref }, ...(albumIds.length > 0 ? [{ lidarrAlbumId: { in: albumIds } }] : [])] });
                if (wanted === 0) await removeFailedDownload(ref, removalReason, { searchAgain: false, blocklist: false });
            } catch (error) {
                logger.error(`[Lidarr] Could not remove download ${ref} from Lidarr's queue:`, error);
            }
        }
        for (const albumId of new Set(active.map((j) => j.lidarrAlbumId).filter((id): id is number => !!id))) {
            const mbids = active.filter((j) => j.lidarrAlbumId === albumId).map((j) => j.targetMbid);
            await this.releaseAlbum(albumId, mbids, letGo);
        }
    }

    /** How many active jobs, other than those let go and those Soulseek is downloading, match `where`. */
    private async stillWanted(letGo: string[], where: Prisma.DownloadJobWhereInput): Promise<number> {
        const active = await prisma.downloadJob.findMany({
            where: { ...where, status: { in: downloadJobs.ACTIVE_STATUSES }, id: { notIn: letGo } },
            select: { metadata: true },
        });
        return active.filter((j) => !downloadJobs.isCarriedBySoulseek(j)).length;
    }

    /**
     * Lidarr stops watching an album unless an active job other than those let go wants it: by its Lidarr id, or by
     * its MusicBrainz id (a job still being added has no Lidarr id yet). A failure is logged, not thrown.
     */
    private async releaseAlbum(albumId: number, mbids: (string | null)[], letGo: string[] = []): Promise<void> {
        const byMbid = mbids.filter((m): m is string => !!m);
        try {
            const wanted = await this.stillWanted(letGo, {
                OR: [{ lidarrAlbumId: albumId }, ...(byMbid.length > 0 ? [{ targetMbid: { in: byMbid } }] : [])],
            });
            if (wanted === 0) await lidarrService.unmonitorAlbum(albumId);
        } catch (error) {
            logger.error(`[Lidarr] Could not stop watching album ${albumId}:`, error);
        }
    }

    /** The answer for a start whose job is gone; an album Lidarr was set watching before failing is released. */
    private async gone(error: unknown, albumMbid: string): Promise<{ success: false; error: string }> {
        const albumId = watchedAlbumOf(error);
        if (albumId !== undefined) await this.releaseAlbum(albumId, [albumMbid]);
        return { success: false, error: JOB_GONE };
    }

    /**
     * The user removes these jobs: Lidarr lets go of the running ones (a Lidarr that cannot be reached does not stop
     * the removal), then the rows go (`downloadJobs.remove`). Returns how many rows came off the list.
     */
    async removeJobs(jobs: downloadJobs.CancellableJob[]): Promise<number> {
        try {
            await this.cancelJobs(jobs);
        } catch (error) {
            logger.warn("Could not stop the downloads in Lidarr before removing them:", error);
        }
        return downloadJobs.remove(jobs);
    }

    /** Lidarr was turned off or its settings cleared: downloads held for it give up with that reason. */
    async failHeldDownloads(): Promise<number> {
        return this.lidarrGaveUp(await downloadJobs.findHeld(), "Lidarr is turned off");
    }

    /**
     * Lidarr gave up on the jobs' album. With Soulseek after Lidarr in the source order, a job Soulseek has not tried
     * leaves Lidarr and Soulseek carries it on, detached, failing it once with both reasons if it fails too. The rest
     * fail with `reason` and `patch`. Returns how many failed here.
     */
    private async lidarrGaveUp(jobs: DownloadJob[], reason: string, patch: { statusText?: string } = {}): Promise<number> {
        const fallback = this.lidarrFallback;
        const untried = jobs.filter(soulseekCanTake);
        const lidarr = { reason, ...patch };
        if (untried.length > 0 && !fallback) {
            logger.error(`No Soulseek fallback is registered, so ${untried.length} job(s) Lidarr gave up on fail: ${reason}`);
        }
        const offered = untried.length > 0 && !!fallback && (await fallback.soulseekFollows());
        const claimed = new Set(offered ? (await downloadJobs.fallBack(untried, lidarr)).map((j) => j.id) : []);
        // An offered job fallBack did not claim is settled or already carried on by Soulseek, so it is not failed.
        const failed = await failCount(offered ? jobs.filter((j) => !untried.includes(j)) : jobs, reason, patch);
        const carried = untried.filter((j) => claimed.has(j.id));
        if (carried.length > 0) {
            await this.letLidarrGo(carried, reason)
                .catch((error) => logger.error(`[DOWNLOAD] Lidarr could not let go of ${carried.length} job(s):`, error));
        }
        for (const job of carried) {
            logger.debug(`[DOWNLOAD] ${job.subject}: Lidarr gave up (${reason}); trying Soulseek`);
            fallback?.carryOn(job, lidarr).catch((error) =>
                logger.error(`[DOWNLOAD] Soulseek could not carry on ${job.subject}:`, error)
            );
        }
        return failed;
    }

    /**
     * Lidarr deleted the album: fail the jobs downloading it without falling
     * back to another album, and forget the id on Discover rows.
     */
    async onAlbumDeleted(lidarrAlbumId: number): Promise<string | undefined> {
        const jobs = await prisma.downloadJob.findMany({
            where: { lidarrAlbumId, status: { in: downloadJobs.ACTIVE_STATUSES } },
            orderBy: { createdAt: "asc" },
        });
        const settled = new Set((await downloadJobs.fail(jobs, "Album removed from Lidarr")).map((j) => j.id));
        await prisma.discoveryAlbum.updateMany({
            where: { lidarrAlbumId },
            data: { lidarrAlbumId: null },
        });
        return jobs.find((j) => settled.has(j.id))?.id;
    }

    /** A job is completed when another job brought in the same album id while this one was running. */
    private async completeFromDuplicate(job: CompletableJob & { targetMbid: string | null; createdAt: Date }): Promise<boolean> {
        if (!job.targetMbid) return false;
        const duplicate = await prisma.downloadJob.findFirst({
            where: { id: { not: job.id }, status: "completed", targetMbid: job.targetMbid, completedAt: { gte: job.createdAt } },
            select: { id: true },
        });
        if (!duplicate) return false;
        logger.debug(`   Completed by duplicate job ${duplicate.id}`);
        return (await downloadJobs.complete([job], { mergedWithJob: duplicate.id })).length > 0;
    }

    // A pending job not started in 10 minutes fails unless held for Lidarr or a manual Soulseek download waiting its
    // turn; a download Kima runs itself fails after `STALLED_AFTER_MS`. A job with no download takes the one Lidarr
    // queued for its album, waits while a search runs, and fails with Lidarr's reason when the search grabs nothing or
    // 15 minutes pass since the last search. Returns how many failed.
    async checkWaitingJobs(snapshot: ReconciliationSnapshot | null): Promise<number> {
        const now = Date.now();
        const active = await prisma.downloadJob.findMany({
            where: { status: { in: downloadJobs.ACTIVE_STATUSES } },
            orderBy: { createdAt: "asc" },
        });

        const neverStarted = active.filter((job) => {
            const meta = (job.metadata as any) ?? {};
            const since = meta.pendingSince ? new Date(meta.pendingSince).getTime() : job.createdAt.getTime();
            const heldOrQueued = downloadJobs.isHeldForLidarr(job) || job.type === downloadJobs.MANUAL_SOULSEEK_TYPE;
            return job.status === "pending" && !heldOrQueued && now - since > this.PENDING_TIMEOUT_MS;
        });
        let failed = await failCount(neverStarted, "Download never started - timed out");
        failed += (await downloadJobs.failStalled()).length;
        if (!snapshot) return failed;

        const queuedForAlbum = new Map<number, LidarrQueueItem[]>();
        for (const item of snapshot.queueItems) {
            if (!item.albumId) continue;
            queuedForAlbum.set(item.albumId, [...(queuedForAlbum.get(item.albumId) ?? []), item]);
        }

        let searching: Set<number> | undefined;
        for (const job of active) {
            if (job.status !== "processing") continue;
            const meta = (job.metadata as any) ?? {};

            if (job.lidarrRef) {
                const item = snapshot.queue.get(job.lidarrRef);
                if (item) await this.recordProgress(job.id, meta, item);
                continue;
            }

            const queued = (job.lidarrAlbumId ? queuedForAlbum.get(job.lidarrAlbumId) : undefined)?.find(
                (item) => !meta.previousDownloadIds?.includes(item.downloadId)
            );
            if (queued) {
                await this.onDownloadGrabbed(queued.downloadId, job.targetMbid ?? "", meta.albumTitle ?? "", meta.artistName ?? "", job.lidarrAlbumId!);
                continue;
            }
            if (!job.lidarrAlbumId) continue;
            // Waiting for an album's missing tracks, not for a grab.
            if (meta.parked) continue;

            if (meta.searchCommandId) {
                const search = await lidarrService.searchStatus(meta.searchCommandId);
                if (search.status === "running") continue;
                try {
                    await lidarrService.finishSearch(
                        search,
                        job.lidarrAlbumId,
                        meta.albumTitle ?? job.subject,
                        !job.discoveryBatchId && !meta.hadBundle,
                        meta.lastError
                    );
                } catch (error: any) {
                    if (!(error instanceof AcquisitionError)) throw error;
                    failed += await this.lidarrGaveUp([job], error.message, { statusText: NO_RELEASES_LABEL });
                    continue;
                }
                await downloadJobs.mergeMetadata(job.id, { searchCommandId: null, searchFinishedAt: new Date().toISOString() });
                continue;
            }

            searching ??= await lidarrService.albumsBeingSearched();
            if (searching.has(job.lidarrAlbumId)) continue;
            const since = new Date(meta.searchFinishedAt ?? meta.startedAt ?? job.createdAt).getTime();
            if (now - since < this.GRAB_WAIT_MS) continue;
            if (await this.completeFromDuplicate(job)) continue;
            failed += await this.lidarrGaveUp(
                [job],
                meta.lastError ? `${meta.lastError} - no other release found` : "Lidarr's search grabbed nothing",
                { statusText: NO_RELEASES_LABEL }
            );
        }
        return failed;
    }

    /** Copy Lidarr's view of a running download onto its job, writing only when it changed. */
    private async recordProgress(jobId: string, meta: any, item: LidarrQueueItem): Promise<void> {
        const progress = downloadProgress(item);
        const warning =
            item.errorMessage ||
            (item.trackedDownloadStatus === "warning" ? item.statusMessages?.[0]?.messages?.[0] || item.statusMessages?.[0]?.title : undefined);
        const statusText = meta.parked
            ? meta.statusText
            : warning || (item.status === "downloading" && progress !== undefined ? `Downloading ${progress}%` : `Lidarr: ${item.status}`);
        if (meta.progress === progress && meta.statusText === statusText) return;
        await downloadJobs.mergeMetadata(jobId, { progress, downloadStatus: item.status, statusText });
    }

    /**
     * Complete processing jobs whose album Lidarr now holds in full, matched by Lidarr's album id or the album's
     * MusicBrainz id (catching imports whose webhook never arrived), and scan each album into the library.
     */
    async reconcileWithLidarr(snapshot: ReconciliationSnapshot | null): Promise<{ reconciled: number }> {
        if (!snapshot) return { reconciled: 0 };
        const processing = await prisma.downloadJob.findMany({ where: { status: "processing" } });
        const done = processing.filter((job) =>
            albumComplete(snapshot, { lidarrAlbumId: job.lidarrAlbumId, mbid: job.targetMbid ?? (job.metadata as any)?.lidarrMbid })
        );
        const reconciled = (await downloadJobs.complete(done)).length;
        for (const job of done) {
            await requestScan({
                userId: job.userId,
                source: "lidarr-reconcile",
                albumMbid: job.targetMbid ?? undefined,
                downloadId: job.id,
            });
        }
        if (reconciled > 0) logger.debug(`[RECONCILE] ${reconciled} job(s) complete in Lidarr`);
        return { reconciled };
    }

    /**
     * A job whose download left Lidarr's queue without completing: when Lidarr queued another release for the same
     * album the job follows it; otherwise it fails after missing from the queue for three cycles in a row.
     */
    async syncWithLidarrQueue(snapshot: ReconciliationSnapshot | null): Promise<{ cancelled: number }> {
        if (!snapshot) return { cancelled: 0 };
        const processing = await prisma.downloadJob.findMany({
            where: { status: "processing", lidarrRef: { not: null } },
        });

        let cancelled = 0;
        for (const job of processing) {
            const meta = (job.metadata as any) ?? {};
            if (snapshot.queue.has(job.lidarrRef!)) {
                if (meta.queueSyncMissingCount) await downloadJobs.mergeMetadata(job.id, { queueSyncMissingCount: null });
                continue;
            }

            const replacement = snapshot.queueItems.find(
                (item) =>
                    !!job.lidarrAlbumId &&
                    item.albumId === job.lidarrAlbumId &&
                    item.downloadId !== job.lidarrRef &&
                    !meta.previousDownloadIds?.includes(item.downloadId)
            );
            if (replacement) {
                logger.debug(`   Job ${job.id}: Lidarr replaced its download with ${replacement.downloadId}`);
                if (await downloadJobs.releaseDownload(job.id, job.lidarrRef!, replacement.downloadId)) {
                    await downloadJobs.mergeMetadata(job.id, {
                        downloadId: replacement.downloadId,
                        parked: null,
                        queueSyncMissingCount: null,
                    });
                }
                continue;
            }

            const missing = (meta.queueSyncMissingCount ?? 0) + 1;
            if (missing < this.QUEUE_MISSING_CYCLES) {
                await downloadJobs.mergeMetadata(job.id, { queueSyncMissingCount: missing });
                continue;
            }
            cancelled += await this.lidarrGaveUp([job], "Lidarr removed the download without importing it", {
                statusText: "Removed in Lidarr",
            });
        }
        return { cancelled };
    }
}

export const simpleDownloadManager = new SimpleDownloadManager();
