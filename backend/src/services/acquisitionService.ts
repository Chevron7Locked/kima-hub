/**
 * Album and track acquisition for Discovery Weekly and playlist import: download source
 * selection, behavior matrix routing and job tracking.
 */

import { logger } from "../utils/logger";
import { config } from "../config";
import { prisma } from "../utils/db";
import * as downloadJobs from "./downloads/jobs";
import { failureReason, JOB_GONE } from "./downloads/failureReason";
import { getSystemSettings, soulseekConcurrentDownloads, SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT } from "../utils/systemSettings";
import { soulseekService, type TransferWatch } from "./soulseek";
import { simpleDownloadManager, type StartOutcome } from "./simpleDownloadManager";
import { musicBrainzService } from "./musicbrainz";
import { isLidarrConfigured } from "./lidarrClient";
import { failureCause } from "../utils/outcome";
import { getArtistCorrection } from "./artistCorrection";
import { isMbid } from "./artistIdentity";
import { AcquisitionErrorType, lidarrFailureLabel } from "./lidarr";
import { distributedLock } from "../utils/distributedLock";
import { LockHeldError, LockUnavailableError } from "../utils/lockErrors";
import PQueue from "p-queue";
import { removeSongFiles } from "./library/songFiles";
import { downloadJobsTotal, downloadJobDuration } from "../utils/metrics";
import {
  UserFacingError,
  ConfigurationError,
} from '../utils/errors';

/** What a stopped import answers, and the reason a job it carried on fails with. */
const IMPORT_CANCELLED = "Import cancelled";

/** How long an album acquisition may run once it has a queue slot, not counting the time all its songs wait for a free
 * download that other albums hold. */
export const MAX_ACQUISITION_MS = 5 * 60 * 1000;

/**
 * An album's time limit, running from now. It stops running while every song of the album waits for a free download
 * (`watch` hears the changes), and starts again with the time it had left, so an album is not timed out for the time
 * other albums hold the downloads. It keeps running while any song of the album downloads.
 */
function startLimit(limitMs: number, onExpire: () => void): { watch: TransferWatch; end: () => void } {
    let left = limitMs;
    let waiting = 0;
    let running = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let since = 0;
    let over = false;
    const run = () => {
        if (timer || over) return;
        since = Date.now();
        timer = setTimeout(() => {
            timer = undefined;
            over = true;
            onExpire();
        }, left);
    };
    const pause = () => {
        if (!timer) return;
        clearTimeout(timer);
        timer = undefined;
        left = Math.max(0, left - (Date.now() - since));
    };
    run();
    return {
        watch: (change) => {
            waiting += change.waiting ?? 0;
            running += change.running ?? 0;
            if (waiting > 0 && running === 0) pause();
            else run();
        },
        end: () => {
            over = true;
            pause();
        },
    };
}

/** The reason an album acquisition's signal aborts when it outlasts its limit. */
class AcquisitionTimeout extends Error {
    constructor(limitMs: number) {
        super(`Acquisition timed out after ${Math.round(limitMs / 1000)}s`);
        this.name = "AcquisitionTimeout";
    }
}

/** Why a Soulseek album download stopped once another path (Lidarr's import) completed its job. */
class AlbumArrived extends Error {
    constructor() {
        super("The album arrived from another source");
        this.name = "AlbumArrived";
    }
}

/** Each Soulseek album download running in this process, by job: a cancel, stall, `failAndStop` (a timeout or a
 * Lidarr give-up) or completion of its job aborts it. */
const soulseekAlbumStops = new Map<string, AbortController>();
downloadJobs.onStopped((jobs) => {
    for (const job of jobs) soulseekAlbumStops.get(job.id)?.abort();
});
downloadJobs.onCompleted((jobs) => {
    for (const job of jobs) soulseekAlbumStops.get(job.id)?.abort(new AlbumArrived());
});

/**
 * `queued`'s answer, or a rejection with `signal`'s reason if it aborts before the attempt has its slot. Once it runs,
 * the answer waits for the attempt's own end, which ends its job and removes what landed.
 */
function stopWhileWaiting<T>(queued: Promise<T>, started: () => boolean, signal?: AbortSignal): Promise<T> {
    if (!signal) return queued;
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => { if (!started()) reject(signal.reason); };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        queued.then(
            (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
            (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
        );
    });
}

/** Why Lidarr gave up on an album, and the label Activity shows for it. */
type LidarrGaveUp = { reason: string; statusText?: string };

/** A job's failure: the reason, or for a job carried on from Lidarr each source's reason under Lidarr's label. */
function failureOf(reason: string, carriedFrom?: LidarrGaveUp): { reason: string; patch: Record<string, unknown> } {
    if (!carriedFrom) return { reason, patch: {} };
    const label = downloadJobs.SOURCE_LABEL;
    return {
        reason: `${label.lidarr}: ${carriedFrom.reason}; ${label.soulseek}: ${reason}`,
        patch: carriedFrom.statusText ? { statusText: carriedFrom.statusText } : {},
    };
}

/**
 * A request that finds the by-name lock held looks for the holder's job this often, this many times (2 s in all, the
 * holder's work is one insert), before it leaves the album to the holder.
 */
const HELD_FIND_ATTEMPTS = 20;
const HELD_FIND_POLL_MS = 100;

/** Where an acquisition came from (Discovery batch or Spotify import), for linking its download jobs. */
interface AcquisitionContext {
    userId: string;
    discoveryBatchId?: string;
    spotifyImportJobId?: string;
    existingJobId?: string;
    signal?: AbortSignal;
    /** Set by the album queue: the caller's own stop, and the time limit's, which `signal` is made of. */
    stops?: { caller?: AbortSignal; limit: AbortSignal };
    /** Set by the album queue: how the attempt tells its time limit that its songs wait for a free download. */
    watch?: TransferWatch;
    /** The Lidarr give-up this attempt carries on from: a failed job then says both sources' reasons. */
    carriedFrom?: LidarrGaveUp;
    /**
     * Asked before a download starts: false once whoever asked no longer wants it (an import stopped from another
     * process).
     */
    stillOpen?: () => Promise<boolean>;
}

interface AlbumAcquisitionRequest {
    albumTitle: string;
    artistName: string;
    mbid?: string;
    requestedTracks?: Array<{ title: string; position?: number }>;
}

interface TrackAcquisitionRequest {
    trackTitle: string;
    artistName: string;
    albumTitle?: string;
}

interface AcquisitionResult {
    success: boolean;
    downloadJobId?: string;
    source?: downloadJobs.DownloadSource;
    error?: string;
    errorType?: AcquisitionErrorType;
    isRecoverable?: boolean;
    tracksDownloaded?: number;
    tracksTotal?: number;
    correlationId?: string;
    /** Files a Soulseek attempt that fell short left in the music folder. */
    partialFiles?: string[];
    /** What a Lidarr download `startDownload` took became: started, held for Lidarr, already owned or carried on. */
    outcome?: StartOutcome;
    /** The attempt ended, its job already settled, because the import or its job was stopped or ran out of time. */
    stopped?: true;
    /** With `stopped`: it ran out of time, which is a failure for whoever counts failures. */
    timedOut?: true;
}

interface DownloadBehavior {
    hasPrimarySource: boolean;
    primarySource: downloadJobs.DownloadSource | null;
    hasFallbackSource: boolean;
    fallbackSource: downloadJobs.DownloadSource | null;
}

class AcquisitionService {
    private albumQueue: PQueue;
    private lastConcurrency: number = SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT;

    constructor() {
        this.albumQueue = new PQueue({ concurrency: SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT });
        logger.debug(
            `[Acquisition] Initialized album queue with default concurrency=${SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT}`
        );
    }

    /** Applies the user's concurrency setting to the album queue before it is used. */
    private async updateQueueConcurrency(): Promise<void> {
        const settings = await getSystemSettings();
        const concurrency = soulseekConcurrentDownloads(settings);

        if (concurrency !== this.lastConcurrency) {
            this.albumQueue.concurrency = concurrency;
            this.lastConcurrency = concurrency;
            logger.debug(
                `[Acquisition] Updated album queue concurrency to ${concurrency}`
            );
        }
    }

    /** Picks the download source from the user's settings and which services are actually available. */
    private async getDownloadBehavior(): Promise<DownloadBehavior> {
        const { settings, soulseek: hasSoulseek, lidarr: hasLidarr } = await this.sourcesSetUp();

        const downloadSource =
            settings?.downloadSource === "lidarr" ? "lidarr" : "soulseek";
        const primaryFailureFallback = settings?.primaryFailureFallback;

        // Case 1: No sources available
        if (!hasSoulseek && !hasLidarr) {
            logger.error("[Acquisition] No download sources configured");
            return {
                hasPrimarySource: false,
                primarySource: null,
                hasFallbackSource: false,
                fallbackSource: null,
            };
        }

        // Case 2: Only one source available - use it regardless of preference
        if (hasSoulseek && !hasLidarr) {
            logger.debug("[Acquisition] Source config: primary=soulseek, fallback=none (only source)");
            return {
                hasPrimarySource: true,
                primarySource: "soulseek",
                hasFallbackSource: false,
                fallbackSource: null,
            };
        }

        if (hasLidarr && !hasSoulseek) {
            logger.debug("[Acquisition] Source config: primary=lidarr, fallback=none (only source)");
            return {
                hasPrimarySource: true,
                primarySource: "lidarr",
                hasFallbackSource: false,
                fallbackSource: null,
            };
        }

        // Case 3: Both available - respect user preference for primary
        const userPrimary = downloadSource; // "soulseek" or "lidarr"
        const alternative = userPrimary === "soulseek" ? "lidarr" : "soulseek";

        // Auto-enable fallback if both sources are configured and no explicit setting
        let useFallback =
            primaryFailureFallback !== "none" &&
            primaryFailureFallback === alternative;

        // Only auto-enable fallback if the setting is truly undefined/null (first-time users)
        // "none" is the explicit "skip track" choice and stays off
        if (!useFallback && (primaryFailureFallback === undefined || primaryFailureFallback === null)) {
            useFallback = true;
            logger.debug(
                `[Acquisition] Auto-enabled fallback: ${alternative} (both sources configured)`
            );
        }

        logger.debug(
            `[Acquisition] Source config: primary=${userPrimary}, fallback=${useFallback ? alternative : "none"}`
        );

        return {
            hasPrimarySource: true,
            primarySource: userPrimary,
            hasFallbackSource: useFallback,
            fallbackSource: useFallback ? alternative : null,
        };
    }

    /**
     * Records on the job that Lidarr is trying it, and which attempt this is, with its status text. False when the job
     * has settled (the user cancelled it), and nothing is written.
     */
    private async recordLidarrAttempt(jobId: string, attemptNumber: number): Promise<boolean> {
        const statusText = `${downloadJobs.SOURCE_LABEL.lidarr} #${attemptNumber}`;
        const patch = { currentSource: "lidarr", lidarrAttempts: attemptNumber, statusText };
        if (!(await downloadJobs.mergeActiveMetadata(jobId, patch))) return false;
        logger.debug(`[Acquisition] Updated job ${jobId}: ${statusText}`);
        return true;
    }

    /**
     * With an album id, the release group's own credit names the artist; a name
     * guess is used only when there is no id to read it from.
     */
    private async canonicalArtistName(request: AlbumAcquisitionRequest): Promise<string> {
        if (request.mbid && isMbid(request.mbid)) {
            const group = await musicBrainzService.getReleaseGroup(request.mbid);
            if (group.kind === "answered") {
                return group.value?.["artist-credit"]?.[0]?.artist?.name ?? request.artistName;
            }
            logger.warn(`[Acquisition] Release group ${request.mbid}: ${group.kind === "absent" ? "not on MusicBrainz" : failureCause(group)}`);
            return request.artistName;
        }
        try {
            const correction = await getArtistCorrection(request.artistName);
            return correction?.corrected ? correction.canonicalName : request.artistName;
        } catch (error) {
            logger.warn(`[Acquisition] Artist correction failed for "${request.artistName}":`, error);
            return request.artistName;
        }
    }

    /**
     * The import this acquisition is for was stopped: in this process (the signal) or in another (its stored status).
     */
    private async importStopped(context: AcquisitionContext): Promise<boolean> {
        if (context.signal?.aborted) return true;
        if (!(await this.importOpen(context))) return true;
        // A stop that landed during the check above also aborts the signal, so it is read again.
        return !!context.signal?.aborted;
    }

    /** Whether the caller's own check (`stillOpen`) still wants the download; one that cannot be read is logged
     * and counts as open. */
    private async importOpen(context: AcquisitionContext): Promise<boolean> {
        if (!context.stillOpen) return true;
        try {
            return await context.stillOpen();
        } catch (error: any) {
            const owner = context.existingJobId
                ? `job ${context.existingJobId}`
                : context.spotifyImportJobId
                  ? `import ${context.spotifyImportJobId}`
                  : context.discoveryBatchId
                    ? `week ${context.discoveryBatchId}`
                    : `user ${context.userId}`;
            logger.warn(
                `[Acquisition] Could not read whether the download for ${owner} is still wanted; counting it wanted: ${error?.message ?? error}`
            );
            return true;
        }
    }

    /**
     * Acquire an album from Soulseek or Lidarr per the user's settings, with fallback; queued so albums run in
     * parallel.
     */
    async acquireAlbum(
        request: AlbumAcquisitionRequest,
        context: AcquisitionContext
    ): Promise<AcquisitionResult> {
        return this.runUnderAlbumLimit(context, (limited) => this.acquireAlbumInternal(request, limited));
    }

    /**
     * Whether Soulseek follows Lidarr in the source order today, or Lidarr is no longer a source: the test for an
     * album Lidarr gave up on after taking it.
     */
    async soulseekFollowsLidarr(): Promise<boolean> {
        const order = this.sourceOrder(await this.getDownloadBehavior(), { albumTitle: "", artistName: "", mbid: "-" });
        return order.includes("soulseek") && order.indexOf("soulseek") > order.indexOf("lidarr");
    }

    /**
     * Soulseek carries on an album job Lidarr gave up on (`downloadJobs.fallBack` claimed it), in the album queue
     * under the same limit; a `signal` aborts it, its job stopped. When Soulseek fails too, the job fails once with
     * both reasons and Lidarr's status text. An error that escapes fails the job the same way, if still active, and
     * is thrown on.
     */
    async carryOnFromLidarr(
        job: { id: string; userId: string } & downloadJobs.AlbumJobFields,
        lidarr: LidarrGaveUp,
        signal?: AbortSignal
    ): Promise<AcquisitionResult> {
        const { artistName = "", albumTitle = "", ...album } = downloadJobs.albumRequestOf(job);
        const request = { artistName, albumTitle, ...album };
        try {
            return await this.runUnderAlbumLimit({ userId: job.userId, existingJobId: job.id, carriedFrom: lidarr, signal }, async (context) => {
                const result = await this.acquireAlbumViaSoulseek(request, context, true);
                if (!result.success && !result.stopped) {
                    const { reason, patch } = failureOf(result.error || "unknown error", lidarr);
                    await this.settleJob(job.id, reason, patch);
                }
                return result;
            });
        } catch (error) {
            await this.stopJob(job.id, failureReason(error), lidarr);
            throw error;
        }
    }

    /** Runs an album attempt in the album queue, under the acquisition limit; a stopped caller stops its job. */
    private async runUnderAlbumLimit(
        context: AcquisitionContext,
        attempt: (context: AcquisitionContext) => Promise<AcquisitionResult>
    ): Promise<AcquisitionResult> {
        await this.updateQueueConcurrency();

        // The limit counts from the queue slot, not the wait for one or for a free download, and aborts as a stop does.
        // A caller's stop while the album waits for its slot answers at once, and the slot then skips the attempt. A
        // stop once it runs is answered when the attempt ends, so the slot is held and the songs' fate is settled.
        const caller = context.signal;
        let started = false;
        const queued = this.albumQueue.add(async () => {
            caller?.throwIfAborted();
            started = true;
            const limit = new AbortController();
            const clock = startLimit(MAX_ACQUISITION_MS, () => limit.abort(new AcquisitionTimeout(MAX_ACQUISITION_MS)));
            const signal = caller ? AbortSignal.any([caller, limit.signal]) : limit.signal;
            try {
                return await attempt({ ...context, signal, stops: { caller, limit: limit.signal }, watch: clock.watch });
            } finally {
                clock.end();
            }
        });

        let answer: AcquisitionResult;
        try {
            answer = (await stopWhileWaiting(queued, () => started, caller)) as AcquisitionResult;
        } catch (error) {
            if (caller?.aborted) await this.stopJob(context.existingJobId);
            throw error;
        }
        // A stopped answer has settled its job, so the caller's stop is told as an abort without settling it again.
        if (caller?.aborted && answer.stopped) throw caller.reason;
        return answer;
    }

    /** Fails the job a stopped or broken attempt carried on with `reason`, if still active, logging a failed write. */
    private async stopJob(jobId: string | undefined, reason = IMPORT_CANCELLED, carriedFrom?: LidarrGaveUp): Promise<void> {
        if (!jobId) return;
        const failure = failureOf(reason, carriedFrom);
        await this.settleJob(jobId, failure.reason, failure.patch).catch((e) =>
            logger.error(`[Acquisition] Failed to stop job ${jobId}: ${e?.message ?? e}`)
        );
    }

    /** A stopped attempt's answer, once the job it carried on has failed: the time limit's reason when it alone ended
     * the attempt, a cancel when anyone stopped it, even after the limit ran out. */
    private async stopped(context: AcquisitionContext, jobId: string | undefined): Promise<AcquisitionResult> {
        const limitReason = (await this.limitEndedIt(context, jobId)) ? context.stops?.limit.reason : undefined;
        const timeout = limitReason instanceof AcquisitionTimeout ? limitReason : undefined;
        const error = timeout ? timeout.message : IMPORT_CANCELLED;
        await this.stopJob(jobId, error, context.carriedFrom);
        if (timeout) return { success: false, error, stopped: true, timedOut: true };
        return { success: false, error, stopped: true };
    }

    /** What a track a stopped import never downloaded answers. */
    private importCancelled(): AcquisitionResult {
        return { success: false, error: IMPORT_CANCELLED, stopped: true };
    }

    /** The answer for a job another path settled (the user cancelled it): not failed again, nor counted failed. */
    private jobStopped(jobId: string): AcquisitionResult {
        return { success: false, stopped: true, downloadJobId: jobId, error: "Download stopped" };
    }

    /** The sources to try for an album, primary first; none when none is set up. With no album id, Soulseek alone. */
    private sourceOrder(behavior: DownloadBehavior, request: AlbumAcquisitionRequest): downloadJobs.DownloadSource[] {
        const { primarySource, hasFallbackSource, fallbackSource } = behavior;
        if (!primarySource) return [];
        if (!request.mbid) return ["soulseek"];
        const fallback = hasFallbackSource ? fallbackSource : null;
        return [primarySource, ...(fallback && fallback !== primarySource ? [fallback] : [])];
    }

    /**
     * The queued body of acquireAlbum. An error that escapes fails the job it carries, if still active, with its
     * `failureReason`, and is thrown on.
     */
    private async acquireAlbumInternal(
        request: AlbumAcquisitionRequest,
        context: AcquisitionContext
    ): Promise<AcquisitionResult> {
        const albumJob = { id: context.existingJobId };
        try {
            return await this.acquireFromSources(request, context, albumJob);
        } catch (error) {
            if (albumJob.id) {
                await this.settleJob(albumJob.id, failureReason(error)).catch((e) =>
                    logger.error(`[Acquisition] Failed to fail job ${albumJob.id}: ${e?.message ?? e}`)
                );
            }
            throw error;
        }
    }

    /** Whether Soulseek or Lidarr is set up to download from. A settings read that fails throws. */
    async hasDownloadSource(): Promise<boolean> {
        const { soulseek, lidarr } = await this.sourcesSetUp();
        return soulseek || lidarr;
    }

    /** Which download sources are set up, with the settings read. A failed read throws, never answering "none". */
    private async sourcesSetUp() {
        const settings = await getSystemSettings();
        return { settings, soulseek: await soulseekService.isSetUp(), lidarr: isLidarrConfigured(settings) };
    }

    /** Tries each source in order; `albumJob.id` follows the job the attempts carry on. */
    private async acquireFromSources(
        request: AlbumAcquisitionRequest,
        context: AcquisitionContext,
        albumJob: { id?: string }
    ): Promise<AcquisitionResult> {
        if (await this.importStopped(context)) return this.stopped(context, albumJob.id);

        const startTime = Date.now();
        logger.debug(
            `\n[Acquisition] Acquiring album: ${request.artistName} - ${request.albumTitle} (queue: ${this.albumQueue.size} pending, ${this.albumQueue.pending} active)`
        );

        const { soulseek: soulseekAvailable, lidarr: lidarrAvailable } = await this.sourcesSetUp();

        if (!soulseekAvailable && !lidarrAvailable) {
            throw new ConfigurationError(
                'No download sources configured. Please configure Soulseek or Lidarr in settings.'
            );
        }

        // MBID only required when Soulseek is unavailable (Lidarr needs it)
        if (!request.mbid && !soulseekAvailable) {
            throw new UserFacingError('Album MBID is required when Soulseek is not available', 400, 'INVALID_INPUT');
        }

        const artistName = await this.canonicalArtistName(request);
        if (artistName !== request.artistName) {
            logger.debug(`[Acquisition] Artist corrected: "${request.artistName}" → "${artistName}"`);
            request = { ...request, artistName };
        }

        const behavior = await this.getDownloadBehavior();

        // No source can find an album with neither an album id nor a track list.
        const findable = Boolean(request.mbid || request.requestedTracks?.length);
        let result: AcquisitionResult = {
            success: false,
            error: findable ? "No download source can take this album" : "Album MBID or track list required",
        };

        const sources = findable ? this.sourceOrder(behavior, request) : [];
        logger.debug(`[Acquisition] Sources in order: ${sources.join(", ") || "none"}`);
        // With no source to try the attempt fails with a reason, never throws.
        if (sources.length === 0 && albumJob.id) await this.settleJob(albumJob.id, result.error);
        // With two sources, a failed attempt leaves the job open: the next source carries it on, and when every
        // source fails the job fails once with each one's reason. A job cancelled or removed meanwhile is left.
        const leaveJobOpen = sources.length > 1;
        const reasons: string[] = [];
        // Songs a short Soulseek attempt left go to `startDownload`, which removes them once the whole album is coming.
        let partialFiles: string[] | undefined;
        // Set once Lidarr failed: the failed job then reads Lidarr's label for why.
        let lidarrLabel: string | undefined;
        for (const [index, source] of sources.entries()) {
            if (index > 0 && (await this.importStopped(context))) {
                result = await this.stopped(context, albumJob.id);
                break;
            }
            // A job the user cancelled or removed meanwhile is not tried again; an unreadable check counts as active.
            if (index > 0 && albumJob.id && !(await downloadJobs.stillActiveOrTrue(albumJob.id))) {
                result = this.jobStopped(albumJob.id);
                break;
            }
            const attemptContext = albumJob.id ? { ...context, existingJobId: albumJob.id } : context;
            result = source === "soulseek"
                ? await this.acquireAlbumViaSoulseek(request, attemptContext, leaveJobOpen)
                : await this.acquireAlbumViaLidarr(request, attemptContext, {
                    leaveJobOpen,
                    partialFiles,
                    soulseekNext: sources[index + 1] === "soulseek",
                });
            albumJob.id = result.downloadJobId ?? albumJob.id;
            // A stopped attempt (its job was cancelled) ends the import's tries too.
            if (result.success || result.stopped) break;
            partialFiles = result.partialFiles;
            if (source === "lidarr") lidarrLabel = lidarrFailureLabel(result.errorType);
            const reason = result.error || "unknown error";
            logger.debug(`[Acquisition] ${source} failed: ${reason}`);
            reasons.push(leaveJobOpen ? `${downloadJobs.SOURCE_LABEL[source]}: ${reason}` : reason);
        }
        if (!result.success && !result.stopped && albumJob.id && leaveJobOpen) {
            const failureMeta = lidarrLabel ? { statusText: lidarrLabel } : {};
            await this.settleJob(albumJob.id, reasons.join("; ") || result.error || "Download failed", failureMeta);
        }

        // A stop someone asked for is not a failed download, so it is not counted as one; running out of time is.
        if (result.stopped && !result.timedOut) return result;

        const duration = (Date.now() - startTime) / 1000;
        const source = result.source || 'unknown';
        const status = result.success ? 'success' : 'failed';

        downloadJobsTotal.inc({ source, status });
        downloadJobDuration.observe({ source, status }, duration);

        return result;
    }

    /**
     * After an attempt fell short: only a stopped import makes it a stop, so any other failure keeps its own reason.
     * A stop check that cannot be read counts as not stopped unless the signal aborted (`importOpen` logs it).
     */
    private async stoppedAfter(context: AcquisitionContext, outcome: unknown): Promise<boolean> {
        const stopped = await this.importStopped(context);
        if (stopped) logger.debug(`[Acquisition] Import stopped; the attempt ended with: ${String(outcome)}`);
        return stopped;
    }

    /** The time limit ended the attempt, and no one stopped the job or its import after it ran out. */
    private async limitEndedIt(context: AcquisitionContext, jobId: string | undefined): Promise<boolean> {
        const { stops } = context;
        if (!(stops?.limit.reason instanceof AcquisitionTimeout) || stops.caller?.aborted) return false;
        if (!(await this.importOpen(context))) return false;
        return !jobId || (await downloadJobs.stillActiveOrTrue(jobId));
    }

    /** Acquire individual tracks via Soulseek, for tracks with no album MBID. */
    async acquireTracks(
        requests: TrackAcquisitionRequest[],
        context: AcquisitionContext
    ): Promise<AcquisitionResult[]> {
        if (await this.importStopped(context)) {
            return requests.map(() => this.importCancelled());
        }

        logger.debug(
            `\n[Acquisition] Acquiring ${requests.length} individual tracks via Soulseek`
        );

        const soulseekAvailable = await soulseekService.isAvailable();
        if (!soulseekAvailable) {
            logger.error(
                `[Acquisition] Soulseek not available for track downloads`
            );
            return requests.map(() => ({
                success: false,
                error: "Soulseek not configured",
            }));
        }

        const musicPath = config.music.musicPath;

        const tracksToDownload = requests.map((req) => ({
            artist: req.artistName,
            title: req.trackTitle,
            album: req.albumTitle || "Unknown Album",
        }));

        try {
            const batchResult = await soulseekService.searchAndDownloadBatch(
                tracksToDownload,
                musicPath,
                context.signal
            );

            logger.debug(
                `[Acquisition] Batch result: ${batchResult.successful}/${requests.length} tracks downloaded`
            );

            // A stop that landed during the batch rejects its searches and downloads without a word of their own.
            const missed = batchResult.outcomes.some((outcome) => !outcome.downloaded);
            const stopped = missed && (await this.stoppedAfter(context, `${batchResult.failed} of ${requests.length} tracks not downloaded`));

            const results: AcquisitionResult[] = requests.map((_, i) => {
                const outcome = batchResult.outcomes[i];
                if (!outcome.downloaded && stopped) return this.importCancelled();
                return {
                    success: outcome.downloaded,
                    source: "soulseek" as const,
                    tracksDownloaded: outcome.downloaded ? 1 : 0,
                    tracksTotal: 1,
                    error: outcome.error,
                };
            });

            return results;
        } catch (error: any) {
            if (await this.stoppedAfter(context, error)) {
                return requests.map(() => this.importCancelled());
            }
            logger.error(
                `[Acquisition] Batch track download error: ${error.message}`
            );
            const reason = failureReason(error, "Soulseek");
            return requests.map(() => ({ success: false, error: reason }));
        }
    }

    /**
     * Acquire an album via Soulseek track by track, using MusicBrainz for the
     * track list. The job completes inline, with no webhook. With `leaveJobOpen`, a failure leaves the job running.
     */
    private async acquireAlbumViaSoulseek(
        request: AlbumAcquisitionRequest,
        context: AcquisitionContext,
        leaveJobOpen = false
    ): Promise<AcquisitionResult> {
        if (await this.importStopped(context)) return this.stopped(context, context.existingJobId);

        logger.debug(
            `[Acquisition/Soulseek] Downloading: ${request.artistName} - ${request.albumTitle}`
        );

        const musicPath = config.music.musicPath;

        let job: any;
        const cancel = new AbortController();
        // Lidarr's import completed the job, so this download answers as Lidarr's success.
        const arrived = () => cancel.signal.reason instanceof AlbumArrived;
        const arrivedAnswer = (jobId: string): AcquisitionResult => ({ success: true, source: "lidarr", downloadJobId: jobId });
        try {
            job = await this.createDownloadJob(request, context);
            if (!job) return this.jobStopped(context.existingJobId!);
            soulseekAlbumStops.set(job.id, cancel);
            context = { ...context, signal: context.signal ? AbortSignal.any([context.signal, cancel.signal]) : cancel.signal };

            const jobMetadata = (job.metadata as any) || {};
            const soulseekAttempts = (jobMetadata.soulseekAttempts || 0) + 1;
            const started = await downloadJobs.startInProcess(job.id, {
                currentSource: "soulseek",
                soulseekAttempts,
                statusText: `${downloadJobs.SOURCE_LABEL.soulseek} #${soulseekAttempts}`,
            });
            // A job another path settled meanwhile (the user cancelled it) is not downloaded: it answers stopped.
            if (!started) return this.jobStopped(job.id);

            let tracks: Array<{ title: string; position?: number }>;

            if (request.requestedTracks && request.requestedTracks.length > 0) {
                tracks = request.requestedTracks;
                logger.debug(
                    `[Acquisition/Soulseek] Using ${tracks.length} requested tracks (not full album)`
                );
            } else {
                // From MusicBrainz. With no track list there is an mbid: `findable` gates acquireFromSources, and
                // carryOnFromLidarr takes only a job Lidarr held, and Lidarr holds only an album with an mbid
                // (`sourceOrder`, `soulseekCanTake`).
                const mbTracks = await musicBrainzService.getAlbumCatalogue(request.mbid!);
                if (mbTracks.kind === "answered") {
                    tracks = mbTracks.value.recordings.map((rec) => ({
                        title: rec.title,
                        position: rec.position ?? undefined,
                    }));
                } else if (mbTracks.kind === "absent") {
                    logger.debug(
                        `[Acquisition/Soulseek] MusicBrainz has no tracks`
                    );
                    await this.failAttempt(job.id, "Could not get track list from MusicBrainz", leaveJobOpen);
                    return {
                        success: false,
                        downloadJobId: job.id,
                        error: "Could not get track list from MusicBrainz",
                    };
                } else {
                    // A failed lookup must not look like "the album has no
                    // tracks": the job fails with the real cause.
                    logger.warn(`[Acquisition/Soulseek] Track list lookup for job ${job.id} failed: ${failureCause(mbTracks)}`);
                    const reason = "The track list could not be read from MusicBrainz";
                    await this.failAttempt(job.id, reason, leaveJobOpen);
                    return { success: false, downloadJobId: job.id, error: reason };
                }

                logger.debug(
                    `[Acquisition/Soulseek] Found ${tracks.length} tracks for album`
                );
            }

            // One album-level search (1-2 network calls) rather than one per track
            const batchResult = await soulseekService.searchAndDownloadAlbum(
                request.artistName,
                request.albumTitle,
                tracks,
                musicPath,
                context.signal,
                context.watch
            );

            // The whole album came another way, so every song this download left goes.
            const leaveForArrival = async () => {
                await removeSongFiles(batchResult.files ?? []).catch((e) =>
                    logger.warn(`[Acquisition/Soulseek] Could not remove a duplicate download's songs: ${e?.message ?? e}`)
                );
                return arrivedAnswer(job.id);
            };
            if (arrived()) return leaveForArrival();

            // A stop removes every song and answers the stop. Only the time limit keeps the songs, when they reach
            // the threshold.
            const successThreshold = Math.ceil(tracks.length * 0.5);
            const isSuccess = batchResult.successful >= successThreshold;
            const found = `${batchResult.successful}/${tracks.length} songs`;
            const keptAtLimit = isSuccess && (await this.limitEndedIt(context, job.id));
            if (!keptAtLimit && (await this.stoppedAfter(context, found))) {
                await removeSongFiles(batchResult.files ?? []).catch((e) =>
                    logger.warn(`[Acquisition/Soulseek] Could not remove a stopped attempt's songs: ${e?.message ?? e}`)
                );
                return this.stopped(context, job.id);
            }

            if (batchResult.successful === 0) {
                await this.failAttempt(job.id, `No tracks found on Soulseek (searched ${tracks.length} tracks)`, leaveJobOpen);
                return {
                    success: false,
                    tracksTotal: tracks.length,
                    downloadJobId: job.id,
                    error: `No tracks found on Soulseek (searched ${tracks.length} tracks)`,
                };
            }

            logger.debug(
                `[Acquisition/Soulseek] Downloaded ${batchResult.successful}/${tracks.length} tracks (threshold: ${successThreshold})`
            );

            // Soulseek has no webhook, so the job ends here.
            const counts = { tracksDownloaded: batchResult.successful, tracksTotal: tracks.length };
            let completedHere = false;
            if (isSuccess) completedHere = await this.settleJob(job.id, undefined, counts);
            else {
                const shortfall = `Only ${batchResult.successful}/${tracks.length} tracks found`;
                await this.failAttempt(job.id, shortfall, leaveJobOpen, counts);
            }
            // Lidarr's import can complete the job while this download settles it, before its listeners hear of it.
            if (!completedHere && (arrived() || (await this.completedElsewhere(job.id)))) return leaveForArrival();

            return {
                success: isSuccess,
                source: "soulseek",
                downloadJobId: job.id,
                tracksDownloaded: batchResult.successful,
                tracksTotal: tracks.length,
                error: isSuccess
                    ? undefined
                    : `Only ${batchResult.successful}/${tracks.length} tracks found`,
                partialFiles: isSuccess ? undefined : batchResult.files,
            };
        } catch (error: any) {
            if (arrived()) return arrivedAnswer(job.id);
            if (await this.stoppedAfter(context, error)) {
                return this.stopped(context, job?.id ?? context.existingJobId);
            }
            logger.error(`[Acquisition/Soulseek] Error: ${error.message}`);
            const reason = failureReason(error, "Soulseek");
            if (job) {
                await this.failAttempt(job.id, reason, leaveJobOpen).catch((e) =>
                    logger.error(
                        `[Acquisition/Soulseek] Failed to update job status: ${e.message}`
                    )
                );
            }
            return { success: false, downloadJobId: job?.id, error: reason };
        } finally {
            if (job && soulseekAlbumStops.get(job.id) === cancel) soulseekAlbumStops.delete(job.id);
        }
    }

    /**
     * Acquire an album via Lidarr; the job completes when its webhook arrives. With `leaveJobOpen`, a download that
     * cannot start leaves the job open. `partialFiles` are a short Soulseek attempt's songs, for `startDownload`, and
     * `soulseekNext` says Soulseek is the next source.
     */
    private async acquireAlbumViaLidarr(
        request: AlbumAcquisitionRequest,
        context: AcquisitionContext,
        { leaveJobOpen = false, partialFiles, soulseekNext = false }: {
            leaveJobOpen?: boolean; partialFiles?: string[]; soulseekNext?: boolean;
        } = {}
    ): Promise<AcquisitionResult> {
        if (await this.importStopped(context)) return this.stopped(context, context.existingJobId);

        logger.debug(
            `[Acquisition/Lidarr] Downloading: ${request.artistName} - ${request.albumTitle}`
        );

        if (!request.mbid) {
            return {
                success: false,
                error: "Album MBID required for Lidarr download",
            };
        }

        let job: any;
        try {
            job = await this.createDownloadJob(request, context);
            if (!job) return this.jobStopped(context.existingJobId!);

            const jobMetadata = (job.metadata as any) || {};
            const lidarrAttempts = (jobMetadata.lidarrAttempts || 0) + 1;
            // A job another path settled meanwhile (the user cancelled it) never reaches Lidarr: it answers stopped.
            if (!(await this.recordLidarrAttempt(job.id, lidarrAttempts))) return this.jobStopped(job.id);

            const isDiscovery = !!context.discoveryBatchId;
            const result = await simpleDownloadManager.startDownload(
                job.id,
                request.artistName,
                request.albumTitle,
                request.mbid,
                isDiscovery,
                { leaveJobOpen, partialFiles, soulseekNext }
            );

            if (result.success) {
                logger.debug(
                    result.outcome === "started"
                        ? `[Acquisition/Lidarr] Download started (correlation: ${result.correlationId})`
                        : `[Acquisition/Lidarr] Download not started: ${result.outcome}`
                );

                return {
                    success: true,
                    source: "lidarr",
                    downloadJobId: job.id,
                    correlationId: result.correlationId,
                    outcome: result.outcome,
                };
            } else {
                // A job another path settled while the start was in flight is a stop, whatever the import says.
                if (result.error === JOB_GONE) return this.jobStopped(job.id);
                if (await this.stoppedAfter(context, result.error)) return this.stopped(context, job.id);
                logger.error(
                    `[Acquisition/Lidarr] Failed to start: ${result.error}`
                );

                await this.failAttempt(job.id, result.error ?? "Lidarr could not start the download", leaveJobOpen);

                return {
                    success: false,
                    downloadJobId: job.id,
                    error: result.error,
                    errorType: result.errorType,
                    isRecoverable: result.isRecoverable,
                };
            }
        } catch (error: any) {
            if (await this.stoppedAfter(context, error)) return this.stopped(context, job?.id ?? context.existingJobId);
            logger.error(`[Acquisition/Lidarr] Error: ${error.message}`);
            const reason = failureReason(error, "Lidarr");
            if (job) {
                await this.failAttempt(job.id, reason, leaveJobOpen).catch((e) =>
                    logger.error(
                        `[Acquisition/Lidarr] Failed to update job status: ${e.message}`
                    )
                );
            }
            return { success: false, downloadJobId: job?.id, error: reason };
        }
    }

    /**
     * Create the DownloadJob for an acquisition, linked to its batch or import, reusing an existing job for the same
     * album. A job to carry on that is gone answers null: nothing would show the download.
     */
    private async createDownloadJob(
        request: AlbumAcquisitionRequest,
        context: AcquisitionContext
    ): Promise<any> {
        if (context.existingJobId) {
            logger.debug(
                `[Acquisition] Using existing download job: ${context.existingJobId}`
            );
            return prisma.downloadJob.findUnique({ where: { id: context.existingJobId } });
        }

        return (await this.findOrCreateDownloadJob(request, context)).job;
    }

    /**
     * The listener's pending or running job for this album (in this Discover batch, or outside Discover), or a new one;
     * `created` says which. With an album id the active-album unique index decides a race; by name only, a lock does.
     */
    async findOrCreateDownloadJob(
        request: Pick<AlbumAcquisitionRequest, "artistName" | "albumTitle" | "mbid" | "requestedTracks">,
        context: Pick<AcquisitionContext, "userId" | "discoveryBatchId" | "spotifyImportJobId">
    ): Promise<{ job: any; created: boolean }> {
        const dedupKey = request.mbid || `${request.artistName}::${request.albumTitle}`;

        // With an album id the lookup is the active-album index's own (person, album job, id and Discover batch, a
        // dismissed job included). By name there is no index, so the subject stands in for the id.
        const batchId = context.discoveryBatchId || null;
        const findExisting = () =>
            request.mbid
                ? downloadJobs.findActive({ userId: context.userId, type: "album", targetMbid: request.mbid, discoveryBatchId: batchId })
                : prisma.downloadJob.findFirst({
                      where: {
                          userId: context.userId,
                          type: "album",
                          discoveryBatchId: batchId,
                          status: { in: downloadJobs.ACTIVE_STATUSES },
                          subject: `${request.artistName} - ${request.albumTitle}`,
                      },
                      orderBy: { createdAt: "asc" },
                  });

        const existingJob = await findExisting();
        if (existingJob) {
            logger.info(
                `[Acquisition] Download job already exists for album ${dedupKey}, returning existing job ${existingJob.id}`
            );
            return { job: existingJob, created: false };
        }

        const jobData: any = {
            userId: context.userId,
            subject: `${request.artistName} - ${request.albumTitle}`,
            type: "album",
            targetMbid: request.mbid || null,
            metadata: {
                artistName: request.artistName,
                albumTitle: request.albumTitle,
                albumMbid: request.mbid || null,
                // The songs asked for, so a source that carries the job on later fetches only those.
                ...(request.requestedTracks?.length ? { requestedTracks: request.requestedTracks } : {}),
            },
        };
        if (context.discoveryBatchId) {
            jobData.discoveryBatchId = context.discoveryBatchId;
            jobData.metadata.downloadType = "discovery";
        }
        if (context.spotifyImportJobId) {
            jobData.metadata.spotifyImportJobId = context.spotifyImportJobId;
            jobData.metadata.downloadType = "spotify_import";
        }
        const create = async () => {
            const job = await downloadJobs.create(jobData);
            logger.debug(
                `[Acquisition] Created download job: ${job.id} (type: ${jobData.metadata.downloadType || "library"})`
            );
            return { job, created: true };
        };

        if (request.mbid) {
            try {
                return await create();
            } catch (error: any) {
                if (error?.code !== "P2002") throw error;
                const winner = await findExisting();
                if (!winner) throw error;
                return { job: winner, created: false };
            }
        }

        const lockKey = `download-job:${context.userId}:${dedupKey}:${context.discoveryBatchId || 'null'}`;
        const findOrCreate = async () => {
            // Another request may have made it while this one waited for the lock.
            const doubleCheck = await findExisting();
            if (doubleCheck) return { job: doubleCheck, created: false };
            return create();
        };
        try {
            return await distributedLock.withLock(lockKey, 5000, findOrCreate);
        } catch (error) {
            if (error instanceof LockHeldError) {
                // Another request is making this very job: answer with theirs, as the album-id path does for the
                // loser of its race, once it shows. Only a holder that makes none leaves this request without one.
                for (let attempt = 0; attempt < HELD_FIND_ATTEMPTS; attempt++) {
                    await new Promise((resolve) => setTimeout(resolve, HELD_FIND_POLL_MS));
                    const winner = await findExisting();
                    if (winner) return { job: winner, created: false };
                }
                throw error;
            }
            if (!(error instanceof LockUnavailableError)) throw error;
            // With Redis down there is no lock to take, and refusing the download would cost more than the rare
            // duplicate the lock guards against: the lookup above still finds an existing job.
            logger.warn(`[Acquisition] Redis is not reachable: making the download job for ${dedupKey} without its lock`, error);
            return findOrCreate();
        }
    }

    /** A failed attempt fails its job, unless the job is left open for the next source; `patch` joins it either way. */
    private async failAttempt(
        jobId: string,
        error: string,
        leaveJobOpen: boolean,
        patch: Record<string, unknown> = {}
    ): Promise<void> {
        if (!leaveJobOpen) await this.settleJob(jobId, error, patch);
        else if (Object.keys(patch).length > 0) await downloadJobs.mergeMetadata(jobId, patch);
    }

    /** Whether another path completed the job: a cancel or failure is not an arrival. */
    private async completedElsewhere(jobId: string): Promise<boolean> {
        const row = await prisma.downloadJob.findUnique({ where: { id: jobId }, select: { status: true } });
        return !!row && downloadJobs.isCompleted(row.status);
    }

    /**
     * Ends a download job through the download-job module: failed with the reason when one is given, completed
     * otherwise. A job another path settled first is left as it is. `patch` joins the job's metadata. Answers whether
     * this call settled it.
     */
    private async settleJob(
        jobId: string,
        error?: string,
        patch: Record<string, unknown> = {}
    ): Promise<boolean> {
        const failed = error !== undefined;
        const settled = failed
            ? await downloadJobs.fail([{ id: jobId }], error || "Download failed", patch)
            : await downloadJobs.complete([{ id: jobId }], patch);

        logger.debug(
            `[Acquisition] Settled job ${jobId}: ${
                settled.length === 0 ? "already settled" : failed ? `failed, error=${error}` : "completed"
            }`
        );
        return settled.length > 0;
    }
}

// Export singleton instance
export const acquisitionService = new AcquisitionService();
