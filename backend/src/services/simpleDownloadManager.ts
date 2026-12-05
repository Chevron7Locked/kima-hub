/**
 * Album downloads with automatic retry, blocklisting and completion tracking. Holds no
 * in-memory state: the database is the single source of truth, so it survives restarts.
 */

import { logger } from "../utils/logger";
import { LidarrSettingsUnreadable } from "../utils/errors";
import { retryOnConflict } from "../utils/dbConflict";
import { prisma } from "../utils/db";
import { Prisma, PrismaClient, type DownloadJob, type LidarrReleaseOwed } from "@prisma/client";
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
import { failImportedDownload, letGoOfDownload } from "./lidarrRemovals";
import type { LidarrQueueItem } from "../types/lidarr";

type CompletableJob = {
    id: string;
    userId: string;
    subject: string;
    metadata: Prisma.JsonValue;
    discoveryBatchId: string | null;
};

/** What a job asks Lidarr to let go of: its queue download and album, with the album's MusicBrainz id. */
type LidarrHold = Omit<downloadJobs.CancellableJob, "status">;

/** A download or album Lidarr would not let go of, owed with no job to owe it; `mbids` name the album. */
type OwedRelease = { lidarrRef?: string | null; lidarrAlbumId?: number | null; mbids: (string | null)[] };

/** A transaction that conflicts with another is run again, up to this many runs in all. */
const TRANSACTION_RUNS = 3;

const LIDARR_RETRY_DELAYS_MS = [5_000, 20_000];

/** A release owed waits this long for the stuck-work check: a download Lidarr just grabbed may not be in its queue. */
const RELEASE_SETTLE_MS = 60_000;

type TransactionClient = Omit<
    PrismaClient,
    "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;

/** What Lidarr held of a job `fallBack` took, as a release owed. */
function heldOf(job: downloadJobs.FallenBackJob): OwedRelease {
    return { lidarrRef: job.heldRef, lidarrAlbumId: job.heldAlbumId, mbids: [job.targetMbid] };
}

/** The MusicBrainz ids among `mbids` that are there. */
function presentMbids(mbids: (string | null)[]): string[] {
    return mbids.filter((m): m is string => !!m);
}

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

/** Why a start lets go of the album it set Lidarr watching when Lidarr gave up on its job meanwhile. */
const CARRIED_ON = "Lidarr gave up on the download while it was starting; Soulseek carries it on";

/** Why a grab that came after Lidarr gave up on the job, which Soulseek now carries, is owed a release. */
const LATE_GRAB = "Lidarr grabbed the album after Soulseek took the download";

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

/** What a download that `startDownload` took became; `carriedOn`: Lidarr gave up on it meanwhile, for Soulseek. */
export type StartOutcome = "started" | "held" | "alreadyOwned" | "carriedOn";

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
     * Starts a download: Lidarr started (or joined another's download), held until Lidarr is back, owned, or carried
     * on by Soulseek as Lidarr gave up on it meanwhile. `isDiscovery` tags the artist for cleanup; `leaveJobOpen` keeps
     * a failed start open; `partialFiles` go on started or owned. With `soulseekNext` an unreachable Lidarr fails, not
     * holds. An album Lidarr was set watching before a failure is let go, or kept on a held job for its stop.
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
            if (joined === "jobGone") return this.endedMeanwhile(jobId, albumMbid);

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
                await this.releaseAlbumOrOwe(album.id, [albumMbid], "The download's start could not be written", [jobId]);
                throw error;
            });

            if (!started) return this.endedMeanwhile(jobId, albumMbid, album.id);
            await this.removePartialFiles(jobId, partialFiles);
            this.updateActiveDownloadsMetric().catch(() => {});
            return { success: true, outcome: "started", correlationId };
        } catch (error: any) {
            const errorType = error instanceof AcquisitionError ? error.type : undefined;
            const isRecoverable = error instanceof AcquisitionError ? error.isRecoverable : undefined;
            const reason: string = error instanceof Error ? error.message : String(error);
            const watched = watchedAlbumOf(error);

            // A job cancelled, removed or taken for Soulseek meanwhile stops here, whatever Lidarr answered.
            const job = await prisma.downloadJob.findUnique({ where: { id: jobId } });
            if (!job || !downloadJobs.isActive(job.status) || downloadJobs.lidarrGaveUpOn(job)) {
                return this.endedMeanwhile(jobId, albumMbid, watched);
            }

            if (errorType === AcquisitionErrorType.ALREADY_OWNED) {
                // Lidarr has every track, so a kept album stays watched, as any download Lidarr finished does.
                const owned = await this.completeAlreadyOwned(job, reason);
                if (!owned) return { success: false, error: JOB_GONE };
                await this.removePartialFiles(jobId, partialFiles);
                return { success: true, outcome: "alreadyOwned" };
            }

            if (errorType === AcquisitionErrorType.LIDARR_UNAVAILABLE && !soulseekNext) {
                const held = await this.holdForLidarr(job, { artistName, albumTitle, reason, partialFiles }, watched);
                if (held) return { success: true, outcome: "held" };
                return this.endedMeanwhile(jobId, albumMbid, watched);
            }

            logger.error(`   Failed to start download:`, reason);
            // The album Lidarr took before failing, or one an earlier start set watching before a hold, is let go.
            const toLetGo = watched ?? job.lidarrAlbumId ?? undefined;
            const message = failureReason(error, "Lidarr");
            if (toLetGo !== undefined) await this.releaseAlbumOrOwe(toLetGo, [albumMbid], message, [jobId]);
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

    /**
     * Lidarr is down or unhealthy: the job waits as pending until the health monitor resumes it, keeping an album
     * Lidarr was set watching (`watched`) for a stop to let go. False if settled or Lidarr gave up on it.
     */
    private async holdForLidarr(
        job: { id: string },
        { artistName, albumTitle, reason, partialFiles }: { artistName: string; albumTitle: string; reason: string; partialFiles: string[] },
        watched: number | undefined
    ): Promise<boolean> {
        logger.warn(`   ${reason}; waiting for Lidarr`);
        const patch = { artistName, albumTitle, ...(partialFiles.length > 0 && { partialFiles }) };
        return (await downloadJobs.hold([job], patch, watched)).length > 0;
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
     * Lidarr started or already owned. A job that owes a stop at Lidarr is left held for the stuck-work check.
     */
    async resumeHeldDownloads(): Promise<number> {
        const held = await downloadJobs.findHeld();
        let resumed = 0;
        for (const job of held) {
            if (downloadJobs.stopOwedOf(job)) continue;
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
            if (result.outcome === "started" || result.outcome === "alreadyOwned") resumed++;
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
     * job was settled, removed or taken from Lidarr for Soulseek first; "none" means no download to join.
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
     * Lidarr grabbed a release: every job waiting for that album takes the download. A grab no job asked for is
     * Lidarr's own and stays untracked, but one for a job Lidarr gave up on lost the race to `fallBack` and is owed a
     * release.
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
            // Read again: `fallBack` may have taken a job of this album since `waiting` was read.
            const albumJobIds = waiting.filter((j) => wantsAlbum(j, { albumMbid, lidarrAlbumId })).map((j) => j.id);
            const reread = await prisma.downloadJob.findMany({ where: { id: { in: albumJobIds } }, select: { metadata: true } });
            if (reread.some((j) => downloadJobs.lidarrGaveUpOn(j))) {
                // Soulseek has the job, so the stuck-work check has Lidarr let go once its queue lists the download.
                await this.recordReleases([{ lidarrRef: downloadId, lidarrAlbumId, mbids: [albumMbid] }], LATE_GRAB);
                return { matched: false };
            }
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
            await this.giveUpOnLidarr(await prisma.downloadJob.findMany({ where: { id: { in: jobs.map((j) => j.id) } } }), reason);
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
            const settling = counted.map((c) => c.job.id);
            for (const id of albumIds) {
                const mbids = counted.filter((c) => c.job.lidarrAlbumId === id).map((c) => c.job.targetMbid);
                await this.releaseAlbumOrOwe(id, mbids, `Every release failed: ${reason}`, settling);
            }
        }
        const exhausted = counted.filter((c) => c.exhausted).map(({ job, metadata }) => ({ ...job, metadata }));
        for (const job of exhausted) {
            logger.debug(`[RETRY] ${job.subject}: retry limit reached after ${job.attempts} releases`);
            if (await this.completeFromDuplicate(job)) continue;
            await this.giveUpOnLidarr([job], `Every release failed: ${reason}`);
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

    /**
     * The user cancelled these jobs: Lidarr lets go of the running ones. The caller deletes the rows. Answers the ids
     * of those Lidarr could not let go of (their removal or unmonitor failed); one another live job holds counts as
     * let go.
     */
    async cancelJobs(jobs: downloadJobs.CancellableJob[]): Promise<string[]> {
        return this.letLidarrGo(jobs.filter((j) => downloadJobs.isActive(j.status)), "Cancelled");
    }

    // A job's download leaves Lidarr's queue without a blocklist or new search unless another active job shares it or
    // wants its album (even one with no download yet), and an album no other active job wants is unmonitored. Answers
    // the ids of the jobs whose ref or album Lidarr could not let go of; with Lidarr off, none; with its settings
    // unreadable, every job with a ref or album, as Lidarr may hold them.
    private async letLidarrGo(active: LidarrHold[], removalReason: string): Promise<string[]> {
        const letGo = active.map((j) => j.id);
        if (active.length === 0) return [];
        const lidarr = await this.lidarrState("jobs it may hold are not let go");
        if (lidarr === "off") return [];
        if (lidarr === "unreadable") return active.filter((j) => j.lidarrRef || j.lidarrAlbumId).map((j) => j.id);
        const held = new Set<string>();
        const hold = (jobs: { id: string }[]) => jobs.forEach((j) => held.add(j.id));

        // Each ref and album is handled on its own: one that fails is logged and the rest still go.
        // Another job (another user's, or one with no download yet) can share the download or its album; it keeps them.
        for (const ref of new Set(active.map((j) => j.lidarrRef).filter((r): r is string => !!r))) {
            const onRef = active.filter((j) => j.lidarrRef === ref);
            try {
                const albumIds = [...new Set(onRef.map((j) => j.lidarrAlbumId).filter((id): id is number => !!id))];
                const wanted = await this.stillWanted(letGo, { OR: [{ lidarrRef: ref }, ...(albumIds.length > 0 ? [{ lidarrAlbumId: { in: albumIds } }] : [])] });
                if (wanted > 0) continue;
                if (!(await letGoOfDownload(ref, removalReason))) {
                    logger.warn(`[Lidarr] Lidarr still holds download ${ref}: it could not be removed from the queue`);
                    hold(onRef);
                }
            } catch (error) {
                logger.error(`[Lidarr] Could not remove download ${ref} from Lidarr's queue:`, error);
                hold(onRef);
            }
        }
        for (const albumId of new Set(active.map((j) => j.lidarrAlbumId).filter((id): id is number => !!id))) {
            const onAlbum = active.filter((j) => j.lidarrAlbumId === albumId);
            if (!(await this.releaseAlbum(albumId, onAlbum.map((j) => j.targetMbid), letGo))) {
                hold(onAlbum);
            }
        }
        return [...held];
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
     * its MusicBrainz id (a job still being added has no Lidarr id yet). A failure is logged, not thrown; false then.
     */
    private async releaseAlbum(albumId: number, mbids: (string | null)[], letGo: string[] = []): Promise<boolean> {
        const byMbid = presentMbids(mbids);
        try {
            const wanted = await this.stillWanted(letGo, {
                OR: [{ lidarrAlbumId: albumId }, ...(byMbid.length > 0 ? [{ targetMbid: { in: byMbid } }] : [])],
            });
            return wanted > 0 || (await lidarrService.unmonitorAlbum(albumId));
        } catch (error) {
            logger.error(`[Lidarr] Could not stop watching album ${albumId}:`, error);
            return false;
        }
    }

    /**
     * The answer for a start whose job was settled, removed or taken for Soulseek meanwhile; the album it set Lidarr
     * watching (`watched`) is let go. A job Soulseek carries on answers `carriedOn`, so no caller fails it or tries
     * Soulseek again; any other answers `JOB_GONE`.
     */
    private async endedMeanwhile(
        jobId: string,
        albumMbid: string,
        watched?: number
    ): Promise<{ success: true; outcome: "carriedOn" } | { success: false; error: string }> {
        const job = await prisma.downloadJob.findUnique({ where: { id: jobId }, select: { status: true, metadata: true } });
        const carried = !!job && downloadJobs.isActive(job.status) && downloadJobs.lidarrGaveUpOn(job);
        if (watched !== undefined) await this.releaseAlbumOrOwe(watched, [albumMbid], carried ? CARRIED_ON : JOB_GONE);
        return carried ? { success: true, outcome: "carriedOn" } : { success: false, error: JOB_GONE };
    }

    /** Whether Lidarr is on, off, or has settings that cannot be read, logged with what that leaves `leftUndone`. */
    private async lidarrState(leftUndone: string): Promise<"on" | "off" | "unreadable"> {
        try {
            return (await lidarrService.isEnabled()) ? "on" : "off";
        } catch (error) {
            if (!(error instanceof LidarrSettingsUnreadable)) throw error;
            logger.warn(`[Lidarr] ${error.message}; ${leftUndone}`);
            return "unreadable";
        }
    }

    /** `releaseAlbum`, owing the release when Lidarr would not let go: no job is left to owe it. */
    private async releaseAlbumOrOwe(albumId: number, mbids: (string | null)[], reason: string, letGo: string[] = []): Promise<void> {
        if (await this.releaseAlbum(albumId, mbids, letGo)) return;
        await this.recordReleases([{ lidarrAlbumId: albumId, mbids }], reason).then(
            () => logger.warn(`[Lidarr] Lidarr still watches album ${albumId}: owed, for the stuck-work check`),
            (error) => logger.error(`[Lidarr] Lidarr still watches album ${albumId}, and that could not be recorded:`, error)
        );
    }

    /** Lets go of the album each settled job kept at Lidarr (a held job the library already had), or owes it. */
    async releaseKeptAlbums(jobs: { id: string; lidarrAlbumId: number | null; targetMbid: string | null }[], reason: string): Promise<void> {
        for (const job of jobs) {
            if (job.lidarrAlbumId) await this.releaseAlbumOrOwe(job.lidarrAlbumId, [job.targetMbid], reason, [job.id]);
        }
    }

    // The one creator of owed releases, in the caller's transaction when it has one; `payReleases` drops them.
    // Releases of the same download and album within one call are one record.
    private async recordReleases(
        releases: OwedRelease[],
        reason: string,
        db: Pick<TransactionClient, "lidarrReleaseOwed"> = prisma
    ): Promise<LidarrReleaseOwed[]> {
        const byHold = new Map<string, { lidarrRef: string | null; lidarrAlbumId: number | null; mbids: Set<string> }>();
        for (const { lidarrRef = null, lidarrAlbumId = null, mbids } of releases) {
            if (!lidarrRef && !lidarrAlbumId) continue;
            const key = `${lidarrRef}|${lidarrAlbumId}`;
            const merged = byHold.get(key) ?? { lidarrRef, lidarrAlbumId, mbids: new Set<string>() };
            presentMbids(mbids).forEach((m) => merged.mbids.add(m));
            byHold.set(key, merged);
        }
        const data = [...byHold.values()].map((h) => ({ ...h, mbids: [...h.mbids], reason }));
        return data.length === 0 ? [] : db.lidarrReleaseOwed.createManyAndReturn({ data });
    }

    /**
     * Retries each release owed with no job to owe it (`LidarrReleaseOwed`). Returns how many were dropped.
     */
    async retryReleasesOwed(): Promise<number> {
        const settled = { createdAt: { lte: new Date(Date.now() - RELEASE_SETTLE_MS) } };
        return this.payReleases(await prisma.lidarrReleaseOwed.findMany({ where: settled, orderBy: { createdAt: "asc" } }));
    }

    // Drops each record Lidarr lets go of or an active job wants again (that job then owns it). Lidarr cleanly off
    // drops them all; settings that cannot be read keep them. One that throws is logged and kept, for the stuck-work
    // check. Returns how many were dropped.
    private async payReleases(owed: LidarrReleaseOwed[]): Promise<number> {
        if (owed.length === 0) return 0;
        const lidarr = await this.lidarrState("the releases it owes are kept");
        if (lidarr === "unreadable") return 0;
        if (lidarr === "off") return (await prisma.lidarrReleaseOwed.deleteMany({ where: { id: { in: owed.map((d) => d.id) } } })).count;
        let dropped = 0;
        for (const debt of owed) {
            try {
                if (!(await this.payRelease(debt))) continue;
                await prisma.lidarrReleaseOwed.deleteMany({ where: { id: debt.id } });
                dropped++;
            } catch (error) {
                logger.error(`[Lidarr] Could not retry the release owed for ${debt.lidarrRef ?? `album ${debt.lidarrAlbumId}`}:`, error);
            }
        }
        if (dropped < owed.length) {
            logger.warn(`[Lidarr] ${owed.length - dropped} release(s) Lidarr would not take are owed, for the stuck-work check`);
        }
        return dropped;
    }

    // True once nothing is owed: an active job not carried by Soulseek wants the download or album, or Lidarr let go of
    // both, or no longer has the album. The album goes through `releaseAlbum`, which asks that again just before. A
    // download let go while its album is held is forgotten from the record, so it is not asked again.
    private async payRelease(debt: LidarrReleaseOwed): Promise<boolean> {
        const { id, lidarrRef, lidarrAlbumId, mbids, reason } = debt;
        const wanted = await this.stillWanted([], {
            OR: [
                ...(lidarrRef ? [{ lidarrRef }] : []),
                ...(lidarrAlbumId ? [{ lidarrAlbumId }] : []),
                ...(mbids.length > 0 ? [{ targetMbid: { in: mbids } }] : []),
            ],
        });
        if (wanted > 0) return true;
        if (lidarrRef) {
            if (!(await letGoOfDownload(lidarrRef, reason))) return false;
            if (lidarrAlbumId) await prisma.lidarrReleaseOwed.updateMany({ where: { id }, data: { lidarrRef: null } });
        }
        if (!lidarrAlbumId || (await this.releaseAlbum(lidarrAlbumId, mbids))) return true;
        return (await lidarrService.getAlbum(lidarrAlbumId)) === null;
    }

    /**
     * The user removes these jobs: Lidarr lets go of the running ones, those it releases (and any that
     * are settled) come off the list, and a job Lidarr still holds stays open, owing the stop, until the
     * stuck-work check runs `stopAtLidarr` for it again. Returns how many rows came off the list.
     */
    async removeJobs(jobs: downloadJobs.StoppableJob[]): Promise<number> {
        const { letGo } = await this.stopAtLidarr(jobs, { reason: "Removed", remove: true });
        return letGo.length;
    }

    /**
     * One stop at Lidarr for `jobs` as they are when it lands, and for anything one took since they were read. Those
     * let go are removed (`remove`) or cancelled, forgetting an owed stop, but one owing a remove is removed; one still
     * held is marked with the stop it owes (`stopOwed`) for the stuck-work check to retry.
     */
    async stopAtLidarr(
        jobs: downloadJobs.StoppableJob[],
        opts: downloadJobs.StopOwed
    ): Promise<{ letGo: downloadJobs.StoppableJob[]; held: downloadJobs.StoppableJob[] }> {
        // A settled job is asked about only when it owes a stop from an outage that outlasted it.
        const toAsk = jobs.filter((j) => downloadJobs.isActive(j.status) || !!downloadJobs.stopOwedOf(j));
        const askedIds = new Set(toAsk.map((j) => j.id));
        const heldIds = new Set(await this.letLidarrGo(toAsk, "Cancelled"));
        // A stop Lidarr refused is owed even by a row that completed or failed while the answer was in the air:
        // it keeps its status and outcome and gains the mark. Marked before any other write, so a fault there
        // cannot lose the debt; the stuck-work check still runs the stop.
        await downloadJobs.markStopOwed([...heldIds], opts);
        const released = jobs.filter((j) => !heldIds.has(j.id));
        // A cancel's settle skips a row owing a remove; those Lidarr was asked about are read after it and removed.
        const cancelled = opts.remove ? [] : await downloadJobs.cancelUnlessRemoveOwed(released, opts.reason);
        const removingIds = new Set(
            opts.remove
                ? released.map((j) => j.id)
                : await downloadJobs.findOwingRemove(released.filter((j) => askedIds.has(j.id)).map((j) => j.id))
        );
        const removing = released.filter((j) => removingIds.has(j.id));
        const settled = [...cancelled, ...(await downloadJobs.cancel(removing))];

        // A job that took a download or album meanwhile owes the stop on it, marked before Lidarr is asked, and if
        // removed is kept until Lidarr lets go; the mark is forgotten once it has, unless a cancel meets a remove.
        const taken = await this.takenSinceRead(released, settled.map((j) => j.id));
        const takenIds = new Set(taken.map((j) => j.id));
        await downloadJobs.markStopOwed([...takenIds], opts);
        await downloadJobs.remove(removing.filter((j) => !takenIds.has(j.id)));
        const heldLater = new Set(await this.letLidarrGo(taken, "Cancelled"));
        const takenLetGo = [...takenIds].filter((id) => !heldLater.has(id));
        const takenRemoved = takenLetGo.filter((id) => removingIds.has(id));
        for (const id of takenRemoved) {
            await downloadJobs.clearStopOwed(id);
        }
        await downloadJobs.clearStopOwedUnlessRemove(takenLetGo.filter((id) => !removingIds.has(id)));
        await downloadJobs.remove(takenRemoved.map((id) => ({ id })));

        const letGo = released.filter((j) => !heldLater.has(j.id));
        // The rest Lidarr let go of: a remove pays any stop they owed, so its rows forget theirs; a cancel's removed
        // rows forget theirs, and its other rows forget all but a remove marked since (the settle clears its own).
        const rest = letGo.filter((j) => !takenIds.has(j.id));
        if (opts.remove) {
            for (const job of rest.filter((j) => downloadJobs.stopOwedOf(j))) await downloadJobs.clearStopOwed(job.id);
        } else {
            for (const job of rest.filter((j) => removingIds.has(j.id))) await downloadJobs.clearStopOwed(job.id);
            // Only rows Lidarr was asked about: a mark on any other is a debt this stop did not pay.
            await downloadJobs.clearStopOwedUnlessRemove(
                rest.filter((j) => askedIds.has(j.id) && !removingIds.has(j.id)).map((j) => j.id)
            );
        }
        return { letGo, held: jobs.filter((j) => heldIds.has(j.id) || heldLater.has(j.id)) };
    }

    // What the released jobs took at Lidarr after they were read, each with only the download or album it took: of
    // the rows this stop settled, and of those a caller settled owing the stop before it (`failBatchDownloads`). Every
    // move that writes a job's download or album needs the job active, so a settled row keeps what it took.
    private async takenSinceRead(released: downloadJobs.StoppableJob[], settledIds: string[]): Promise<LidarrHold[]> {
        const settledHere = new Set(settledIds);
        const asRead = new Map(
            released
                .filter((j) => settledHere.has(j.id) || (!downloadJobs.isActive(j.status) && !!downloadJobs.stopOwedOf(j)))
                .map((j) => [j.id, j])
        );
        if (asRead.size === 0) return [];
        const now = await prisma.downloadJob.findMany({
            where: { id: { in: [...asRead.keys()] } },
            select: { id: true, lidarrRef: true, lidarrAlbumId: true, targetMbid: true },
        });
        return now.flatMap((row) => {
            const read = asRead.get(row.id)!;
            const lidarrRef = row.lidarrRef !== read.lidarrRef ? row.lidarrRef : null;
            const lidarrAlbumId = row.lidarrAlbumId !== read.lidarrAlbumId ? row.lidarrAlbumId : null;
            return lidarrRef || lidarrAlbumId ? [{ id: row.id, lidarrRef, lidarrAlbumId, targetMbid: row.targetMbid }] : [];
        });
    }

    /** Lidarr was turned off or its settings cleared: downloads held for it give up with that reason. */
    async failHeldDownloads(): Promise<number> {
        return this.giveUpOnLidarr(await downloadJobs.findHeld(), "Lidarr is turned off");
    }

    /**
     * Lidarr gave up on the jobs' album. With Soulseek after Lidarr in the source order, a job Soulseek has not tried
     * leaves Lidarr and Soulseek carries it on, detached, failing it once with both reasons if it fails too. The rest
     * fail with `reason` and `patch`. Returns how many failed here.
     */
    private async giveUpOnLidarr(jobs: DownloadJob[], reason: string, patch: { statusText?: string } = {}): Promise<number> {
        const fallback = this.lidarrFallback;
        const untried = jobs.filter(soulseekCanTake);
        const lidarr = { reason, ...patch };
        if (untried.length > 0 && !fallback) {
            logger.error(`No Soulseek fallback is registered, so ${untried.length} job(s) Lidarr gave up on fail: ${reason}`);
        }
        const offered = untried.length > 0 && !!fallback && (await fallback.soulseekFollows());
        const nothingTaken = { fallen: [] as downloadJobs.FallenBackJob[], owed: [] as LidarrReleaseOwed[] };
        // What Lidarr held of each job taken is owed in the same transaction that takes it, so no fault can lose it.
        // When that write fails, nothing is taken: the jobs stay with Lidarr for its next give-up.
        const { fallen, owed } = offered
            ? await this.withTransaction(async (tx) => {
                const fallen = await downloadJobs.fallBack(untried, lidarr, tx);
                return { fallen, owed: await this.recordReleases(fallen.map(heldOf), reason, tx) };
            }, { logPrefix: "[FALLBACK-TX]" }).catch((error) => {
                logger.error(`[DOWNLOAD] ${untried.length} job(s) Lidarr gave up on stay with it: what it holds could not be owed:`, error);
                return nothingTaken;
            })
            : nothingTaken;
        const taken = new Set(fallen.map((j) => j.id));
        const carried = untried.filter((j) => taken.has(j.id));
        // A grab that landed after `jobs` were read may not be in Lidarr's queue yet, which would count as let go, so
        // its record waits for `retryReleasesOwed` (`RELEASE_SETTLE_MS`); the rest are paid now.
        const refAsRead = new Map(jobs.map((j) => [j.id, j.lidarrRef]));
        const grabbedSinceRead = new Set(
            fallen.filter((j) => j.heldRef && j.heldRef !== refAsRead.get(j.id)).map((j) => j.heldRef)
        );
        await this.payReleases(owed.filter((d) => !d.lidarrRef || !grabbedSinceRead.has(d.lidarrRef))).catch((error) => {
            logger.error(`[DOWNLOAD] ${owed.length} release(s) Lidarr held of jobs Soulseek took are owed, for the stuck-work check:`, error);
        });
        for (const job of carried) {
            logger.debug(`[DOWNLOAD] ${job.subject}: Lidarr gave up (${reason}); trying Soulseek`);
            fallback?.carryOn(job, lidarr).catch((error) =>
                logger.error(`[DOWNLOAD] Soulseek could not carry on ${job.subject}:`, error)
            );
        }
        // Failed after Soulseek is under way, so a fault here leaves no taken job waiting. An offered job is never
        // failed here: one `fallBack` did not take is settled, carried on by Soulseek already, or left with Lidarr.
        return failCount(offered ? jobs.filter((j) => !untried.includes(j)) : jobs, reason, patch);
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
        // One holding an album (a held start resumed, then stuck) owes its stop, for the stuck-work check to run.
        const neverStartedReason = "Download never started - timed out";
        const holding: typeof neverStarted = [];
        const holdingNothing: typeof neverStarted = [];
        for (const job of neverStarted) (job.lidarrRef || job.lidarrAlbumId ? holding : holdingNothing).push(job);
        let failed = await failCount(holdingNothing, neverStartedReason);
        failed += (await downloadJobs.failAndStop(holding, neverStartedReason, { reason: neverStartedReason, remove: false })).length;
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
                    // Lidarr's settings unreadable (as after a save): the job keeps its search, finished next cycle.
                    if (error.type === AcquisitionErrorType.LIDARR_UNAVAILABLE) {
                        logger.debug(`[DOWNLOAD] Search of job ${job.id} left for the next cycle: ${error.message}`);
                        continue;
                    }
                    failed += await this.giveUpOnLidarr([job], error.message, { statusText: NO_RELEASES_LABEL });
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
            failed += await this.giveUpOnLidarr(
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
            cancelled += await this.giveUpOnLidarr([job], "Lidarr removed the download without importing it", {
                statusText: "Removed in Lidarr",
            });
        }
        return { cancelled };
    }
}

export const simpleDownloadManager = new SimpleDownloadManager();
