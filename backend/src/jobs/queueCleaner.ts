import type { SpotifyImportJob } from "@prisma/client";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { requestScan } from "../workers/scanRequest";
import { importStillQueued } from "../workers/queues";
import * as downloadJobs from "../services/downloads/jobs";
import { artistIdentityKey } from "../services/artistIdentity";
import { editionlessKey } from "../services/albumIdentity";
import type { LidarrRun } from "../services/lidarr";

/** Imports the stuck-work check looks at: three that can stall, and a cancelled one whose clean-up stopped part-way. */
const WATCHED_IMPORT_STATES = ["pending", "scanning", "downloading", "cancelled"];

const SCANNING_RETRY_TIMEOUT = 10 * 60 * 1000; // 10 minutes - retry scan
const SCANNING_FAIL_TIMEOUT = 30 * 60 * 1000; // 30 minutes - force fail
const DOWNLOADING_TIMEOUT = 30 * 60 * 1000; // 30 minutes - force completion check
const PENDING_TIMEOUT = 30 * 60 * 1000; // 30 minutes - an import that is no longer in the queue and never began
const CANCEL_CLEANUP_GRACE = 10 * 60 * 1000; // 10 minutes - a cancel still being carried out is left alone
const FAILED_CLOSE_GRACE = 10 * 60 * 1000; // 10 minutes - a failure still closing its downloads is left alone

class QueueCleanerService {
    // Imported on first use and cached
    private discoverWeeklyService: typeof import("../services/discoverWeekly")["discoverWeeklyService"] | null = null;
    private playlistImportService: typeof import("../services/playlistImport")["playlistImportService"] | null = null;

    private async getDiscoverWeeklyService() {
        if (!this.discoverWeeklyService) {
            const module = await import("../services/discoverWeekly");
            this.discoverWeeklyService = module.discoverWeeklyService;
        }
        return this.discoverWeeklyService;
    }

    private async getPlaylistImportService() {
        if (!this.playlistImportService) {
            const module = await import("../services/playlistImport");
            this.playlistImportService = module.playlistImportService;
        }
        return this.playlistImportService;
    }

    /** Moves on Discover batches and Spotify imports that stopped making progress: past their
     * deadline a batch is completed or failed and an import re-scanned or failed. It also sends a
     * failed import's notice when a stop lost it, and retries a download's stop, or a release no job
     * owes, that Lidarr could not take. Runs on a schedule whatever the download source. */
    async recoverStuckWork(): Promise<void> {
        // First, and on its own: a check below that throws, or eats the cycle's time, must not keep a lost notice back.
        try {
            const { announceLostImportFailures } = await import("../services/playlistImport");
            const sent = await announceLostImportFailures();
            if (sent > 0) logger.info(`Sent ${sent} Spotify import failure notice(s) that were lost`);
        } catch (error) {
            logger.error("Could not send lost Spotify import failure notices:", error);
        }
        // Each check on its own, so one that throws does not skip the other.
        try {
            const batches = await prisma.discoveryBatch.count({ where: { status: { in: ["downloading", "scanning"] } } });
            if (batches > 0) {
                const forced = await (await this.getDiscoverWeeklyService()).checkStuckBatches();
                if (forced > 0) logger.debug(`Force-completed ${forced} stuck discovery batch(es)`);
            }
        } catch (error) {
            logger.error("Could not check stuck Discover batches:", error);
        }
        try {
            const imports = await prisma.spotifyImportJob.count({ where: { status: { in: WATCHED_IMPORT_STATES } } });
            if (imports > 0 || (await this.failedImportsWithOpenDownloads()).length > 0) {
                const recovered = await this.checkStuckSpotifyImports();
                if (recovered > 0) logger.debug(`Recovered ${recovered} stuck Spotify import job(s)`);
            }
        } catch (error) {
            logger.error("Could not check stuck Spotify imports:", error);
        }
        try {
            const stopped = await this.retryStopsOwedAtLidarr();
            if (stopped > 0) logger.debug(`Lidarr let go of ${stopped} download(s) a person had removed or cancelled`);
        } catch (error) {
            logger.error("Could not retry the stops owed to Lidarr:", error);
        }
        try {
            const { simpleDownloadManager } = await import("../services/simpleDownloadManager");
            const dropped = await simpleDownloadManager.retryReleasesOwed();
            if (dropped > 0) logger.debug(`${dropped} release(s) owed to Lidarr with no job left to owe them are dropped`);
        } catch (error) {
            logger.error("Could not retry the releases owed to Lidarr:", error);
        }
    }

    /**
     * Downloads a stop asked for while Lidarr was down left open, owing it: runs each one's stop again, in
     * the mode it owes (off the list, or cancelled), until Lidarr lets go — the job may have settled while
     * Lidarr was down, and its stop is owed just the same. Returns how many it settled.
     */
    private async retryStopsOwedAtLidarr(): Promise<number> {
        const owed = await downloadJobs.findOwingStop();
        if (owed.length === 0) return 0;

        // One stopAtLidarr call per mode and reason, so jobs whose stop asks the same thing run together.
        const groups = new Map<string, downloadJobs.StopOwed & { jobs: downloadJobs.StoppableJob[] }>();
        for (const job of owed) {
            // findOwingStop returned this row: its query and `stopOwedOf` are tested to agree, so the stop is there.
            const stop = downloadJobs.stopOwedOf(job)!;
            const key = `${stop.remove}|${stop.reason}`;
            const group = groups.get(key) ?? { ...stop, jobs: [] };
            group.jobs.push(job);
            groups.set(key, group);
        }

        const { simpleDownloadManager } = await import("../services/simpleDownloadManager");
        // One run for the whole cycle: once Lidarr gives no answer, the later groups ask it nothing more.
        const run: LidarrRun = { silent: false };
        let stopped = 0;
        for (const { reason, remove, jobs } of groups.values()) {
            const { letGo } = await simpleDownloadManager.stopAtLidarr(jobs, { reason, remove }, { run });
            stopped += letGo.length;
        }
        return stopped;
    }

    /** Fails an import that never started, re-asks a stuck scan, forces a stuck download's completion check, and
     * finishes a cancel's clean-up or a failed import's download close that stopped part-way (no new notice). Each
     * import is handled on its own: one that throws is logged and not counted. Throws only if the watched imports
     * can't be read. */
    async checkStuckSpotifyImports(): Promise<number> {
        const stuckJobs = await prisma.spotifyImportJob.findMany({
            where: {
                status: { in: WATCHED_IMPORT_STATES },
            },
        });

        let recoveredCount = 0;
        for (const job of stuckJobs) {
            try {
                if (await this.recoverStuckImport(job)) recoveredCount++;
            } catch (err) {
                logger.error(`[IMPORT STUCK] Could not check ${job.status} import ${job.id}:`, err);
            }
        }

        // After the watched imports, so a fault reading these does not keep them back.
        try {
            const { closeImportDownloads } = await import("../services/playlistImport");
            for (const id of await this.failedImportsWithOpenDownloads()) {
                logger.debug(`[IMPORT STUCK] Failed import ${id} still has downloads open - cancelling them`);
                if (await closeImportDownloads(id)) recoveredCount++;
            }
        } catch (err) {
            logger.error("[IMPORT STUCK] Could not check failed imports for open downloads:", err);
        }
        return recoveredCount;
    }

    /** Imports failed longer ago than the grace that a pending or processing download still names. Read from the
     * downloads, which are few, rather than from every failed import. */
    private async failedImportsWithOpenDownloads(): Promise<string[]> {
        const open = await prisma.downloadJob.findMany({
            where: { status: { in: downloadJobs.ACTIVE_STATUSES } },
            select: { metadata: true },
        });
        const ids = [...new Set(
            open.map((d) => (d.metadata as any)?.spotifyImportJobId).filter((id): id is string => typeof id === "string"),
        )];
        if (ids.length === 0) return [];
        const failed = await prisma.spotifyImportJob.findMany({
            where: { id: { in: ids }, status: "failed", updatedAt: { lt: new Date(Date.now() - FAILED_CLOSE_GRACE) } },
            select: { id: true },
        });
        return failed.map((job) => job.id);
    }

    /** Moves one watched import on if it is stuck. True when it was recovered. */
    private async recoverStuckImport(job: SpotifyImportJob): Promise<boolean> {
        const jobAge = Date.now() - job.updatedAt.getTime();

        if (job.status === "cancelled") {
            if (jobAge <= CANCEL_CLEANUP_GRACE) return false;
            logger.debug(`[IMPORT STUCK] Job ${job.id} cancelled ${Math.round(jobAge / 60000)}min ago and still there - finishing its clean-up`);
            try {
                const playlistImportService = await this.getPlaylistImportService();
                await playlistImportService.cancelJob(job.id);
                return true;
            } catch (err: any) {
                logger.warn(`[IMPORT STUCK] Could not finish the clean-up of cancelled import ${job.id}: ${err.message}`);
                return false;
            }
        }

        if (job.status === "pending") {
            if (jobAge <= PENDING_TIMEOUT) return false;
            if (await importStillQueued(job.id)) return false;
            logger.debug(
                `[IMPORT STUCK] Job ${job.id} pending for ${Math.round(jobAge / 60000)}min - it never started, failing`
            );

            // An import that closed while this check ran keeps its outcome, and is not counted as recovered.
            const { failImportJob } = await import("../services/playlistImport");
            return failImportJob(job.id, "Import never started");
        }

        if (job.status === "scanning") {
            // The scan is timed from when it began: re-asking for it touches the row, and must not restart the
            // clock. A row that began scanning before that was stamped is timed from its last touch.
            const scanAge = Date.now() - (job.scanStartedAt ?? job.updatedAt).getTime();
            if (scanAge > SCANNING_FAIL_TIMEOUT) {
                logger.debug(
                    `[IMPORT STUCK] Job ${job.id} stuck in scanning for ${Math.round(scanAge / 60000)}min - force failing`
                );

                // An import that closed while this check ran keeps its outcome, and is not counted as recovered.
                const { failImportJob } = await import("../services/playlistImport");
                return failImportJob(job.id, "Scan timed out after 30 minutes");
            }
            if (jobAge <= SCANNING_RETRY_TIMEOUT) return false;
            logger.debug(
                `[IMPORT STUCK] Job ${job.id} stuck in scanning for ${Math.round(jobAge / 60000)}min - re-queuing scan`
            );

            const result = await requestScan({
                userId: job.userId,
                source: "spotify-import",
                spotifyImportJobId: job.id,
            });
            if (!result.queued) {
                logger.debug(`    Scan skipped: ${result.reason}`);
            }

            // Touch updatedAt so the next check does not queue it again. The counts only go up, and an import
            // that closed while the scan was asked for is left as it is.
            const { recordAlbumProgress } = await import("../services/playlistImport");
            await recordAlbumProgress(job.id, job.albumsCompleted, job.progress);
            // Only a scan that was queued is counted as a recovery, not one that was skipped.
            return result.queued;
        }

        if (job.status === "downloading" && jobAge > DOWNLOADING_TIMEOUT) {
            logger.debug(
                `[IMPORT STUCK] Job ${job.id} stuck in downloading for ${Math.round(jobAge / 60000)}min - forcing completion check`
            );

            // In the import's lane, so it does not run alongside a check a settling job started.
            await downloadJobs.tellOwner("import", job.id);
            return true;
        }
        return false;
    }

    /** Closes complete jobs Lidarr is not fetching whose album the library already holds:
     * the same album id, or the same artist and title with edition words set aside.
     * Covers albums that arrived some other way and requests for an album already owned. */
    async reconcileWithLocalLibrary(): Promise<{ reconciled: number }> {
        // A job Lidarr is fetching is settled by what Lidarr says about its album, and one Soulseek is downloading
        // settles when its download ends: songs it already fetched can be in the library meanwhile. A job held for
        // Lidarr is checked even with the album Lidarr was set watching, which is let go once the job completes.
        const wanted = (
            await prisma.downloadJob.findMany({ where: { status: { in: downloadJobs.ACTIVE_STATUSES } } })
        ).filter((job) => {
            if (job.lidarrAlbumId !== null && !downloadJobs.isHeldForLidarr(job)) return false;
            if (downloadJobs.isCarriedBySoulseek(job)) return false;
            const meta = (job.metadata as any) ?? {};
            return job.targetMbid || (meta.artistName && meta.albumTitle);
        });
        if (wanted.length === 0) return { reconciled: 0 };

        const names = [...new Set(wanted.map((job) => (job.metadata as any)?.artistName).filter(Boolean))] as string[];
        // A name with no letters or digits has no identity key; it is matched by its exact name instead, never by "".
        const keys = names.map((n) => artistIdentityKey(n)).filter(Boolean);
        const keyless = names.filter((n) => !artistIdentityKey(n));
        const localAlbums = await prisma.album.findMany({
            where: {
                tracks: { some: {} },
                OR: [
                    { rgMbid: { in: wanted.map((job) => job.targetMbid).filter((m): m is string => !!m) } },
                    { artist: { identityKey: { in: keys } } },
                    ...(keyless.length > 0 ? [{ artist: { name: { in: keyless } } }] : []),
                ],
            },
            select: { rgMbid: true, title: true, artist: { select: { name: true } } },
        });
        const mbids = new Set(localAlbums.map((a) => a.rgMbid));
        const artistKey = (name: string) => artistIdentityKey(name) || `name:${name}`;
        const owned = new Set(localAlbums.map((a) => `${artistKey(a.artist.name)}|${editionlessKey(a.title)}`));

        const found = wanted.filter((job) => {
            const meta = (job.metadata as any) ?? {};
            return (
                (!!job.targetMbid && mbids.has(job.targetMbid)) ||
                (!!meta.artistName && !!meta.albumTitle && owned.has(`${artistKey(meta.artistName)}|${editionlessKey(meta.albumTitle)}`))
            );
        });
        const { simpleDownloadManager } = await import("../services/simpleDownloadManager");
        const reconciled = await simpleDownloadManager.completeFromLibrary(found, "Already in library");
        if (reconciled > 0) {
            logger.debug(`[LOCAL-RECONCILE] ${reconciled} job(s) found in the library`);
        }
        return { reconciled };
    }
}

// Export singleton instance
export const queueCleaner = new QueueCleanerService();
