import type { Job } from "bullmq";
import { logger } from "../../utils/logger";
import { MusicScannerService, type ScanResult } from "../../services/musicScanner";
import { config } from "../../config";
import { eventBus } from "../../services/eventBus";
import { notificationService } from "../../services/notificationService";
import { coversBasePath } from "../../services/imageStorage";
import { markLibraryChanged } from "../../services/libraryChanged";
import { forgetOwnedIndex } from "../../services/discovery/ownedIndexVersion";
import { prisma } from "../../utils/db";
import { failedForGood } from "../failedForGood";
import { organizeSingles } from "../organizeSingles";

export interface ScanJobData {
    /** Absent for scans nobody asked for. */
    userId?: string;
    /** The album a download or retry brought in. */
    albumMbid?: string;
    /** The artist of a retried track. */
    artistMbid?: string;
    /**
     * What asked for the scan ("manual-scan", "lidarr-webhook", "discover-weekly-completion", "spotify-import",
     * "retry-…").
     */
    source?: string;
    discoveryBatchId?: string;
    spotifyImportJobId?: string;
}

const SCAN_RESULT_KEY = "library-scan";
const GENERIC_SCAN_FAILURE = "the scan stopped with an error; an admin has been told";

type ScanCounts = Pick<ScanResult, "tracksAdded" | "tracksUpdated" | "tracksMissing" | "tracksRemoved" | "tracksCorrupt">;

function scanSummary(r: ScanCounts): string {
    const parts = [
        r.tracksAdded > 0 && `${r.tracksAdded} added`,
        r.tracksUpdated > 0 && `${r.tracksUpdated} updated`,
        r.tracksMissing > 0 && `${r.tracksMissing} missing`,
        r.tracksRemoved > 0 && `${r.tracksRemoved} retired`,
        r.tracksCorrupt > 0 && `${r.tracksCorrupt} corrupt`,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : "No changes";
}

/**
 * Tells the person who asked for a scan that it failed, from the worker's `failed` event, which also fires for a job
 * BullMQ fails without running it (stalled too often). Said once, after the last try: the person's event and tray
 * row, whatever started the scan, and the admins too (bar that person), since the whole library is affected. Only an
 * admin's row, and the admins' own, carry the error text, which can name a path.
 */
export async function reportScanFailure(job: Job<ScanJobData>, error: Error): Promise<void> {
    const { userId } = job.data;
    if (!failedForGood(job, error)) return;
    const notice = {
        type: "error" as const,
        title: "Library scan failed",
        message: error.message || undefined,
        groupKey: SCAN_RESULT_KEY,
        renotify: true,
    };
    const tellAdmins = () =>
        notificationService
            .notifyAdmins(notice, { except: userId })
            .catch((e) => logger.error(`[ScanJob ${job.id}] Failed to tell the admins the scan failed:`, e));
    if (!userId) return tellAdmins();
    const starter = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } }).catch(() => null);
    const message = starter?.role === "admin" ? notice.message : GENERIC_SCAN_FAILURE;
    eventBus.emit({
        type: "scan:complete",
        userId,
        payload: { jobId: String(job.id), error: message || "Scan failed" },
    });
    await notificationService
        .create({ userId, ...notice, message })
        .catch((e) => logger.error(`[ScanJob ${job.id}] Failed to record scan failure:`, e));
    await tellAdmins();
}

export async function processScan(
    job: Job<ScanJobData>
): Promise<ScanResult> {
    const {
        userId,
        albumMbid,
        artistMbid,
        source,
        discoveryBatchId,
        spotifyImportJobId,
    } = job.data;
    const manual = source === "manual-scan";

    logger.debug(`[ScanJob ${job.id}] Starting library scan for user ${userId}`);
    if (source) {
        logger.debug(`[ScanJob ${job.id}] Scan source: ${source}`);
    }
    if (albumMbid) {
        logger.debug(`[ScanJob ${job.id}] Album MBID: ${albumMbid}`);
    }
    if (artistMbid) {
        logger.debug(`[ScanJob ${job.id}] Artist MBID: ${artistMbid}`);
    }

    await job.updateProgress(0);

    // Files left in the old Soulseek/ folder move into Singles/ first, so this scan sees them where they end up. A
    // scan that arrives mid-move waits on that one run; a move that fails does not stop the scan.
    await organizeSingles().catch((e) =>
        logger.warn(`[ScanJob ${job.id}] Moving the old Soulseek folder failed, scanning anyway: ${e instanceof Error ? e.message : String(e)}`),
    );

    let lastEmittedPercent = -1;
    const scanner = new MusicScannerService((progress) => {
        const percent = Math.floor(
            (progress.filesScanned / progress.filesTotal) * 100
        );
        job.updateProgress(percent).catch((err) =>
            logger.error(`Failed to update job progress:`, err)
        );
        if (userId && percent >= lastEmittedPercent + 1) {
            lastEmittedPercent = percent;
            eventBus.emit({
                type: "scan:progress",
                userId,
                payload: { jobId: String(job.id), progress: percent },
            });
        }
    }, coversBasePath());

    const recordLibraryChange = () =>
        markLibraryChanged().catch((e) => logger.error(`[ScanJob ${job.id}] Failed to record the library change:`, e));

    // The music folder in use when the scan runs, so a folder changed in Settings is the one scanned.
    const scanPath = config.music.musicPath;

    logger.debug(`[ScanJob ${job.id}] Scanning path: ${scanPath}`);

    try {
        const result = await scanner.scanLibrary(scanPath);

        await job.updateProgress(100);
        // The scan filed albums and artists the owned-album snapshot has not read.
        forgetOwnedIndex();

        // What a Subsonic client lists changed when the scan added, changed, flagged or retired a song on a library
        // album; a scan that only touched Discover's songs leaves it. A marker that cannot be written is logged and
        // does not fail a scan that found the songs.
        if (result.libraryChanged) {
            await recordLibraryChange();
        }

        if (userId) {
            eventBus.emit({
                type: "scan:complete",
                userId,
                payload: {
                    jobId: String(job.id),
                    result: { tracksAdded: result.tracksAdded, tracksUpdated: result.tracksUpdated, tracksMissing: result.tracksMissing, tracksRemoved: result.tracksRemoved, tracksCorrupt: result.tracksCorrupt } satisfies ScanCounts,
                },
            });
            if (manual) {
                await notificationService
                    .create({
                        userId,
                        type: "system",
                        title: "Library scan finished",
                        message: scanSummary(result),
                        groupKey: SCAN_RESULT_KEY,
                        renotify: true,
                    })
                    .catch((e) => logger.error(`[ScanJob ${job.id}] Failed to record scan result:`, e));
            }
        }

        logger.debug(
            `[ScanJob ${job.id}] Scan complete: +${result.tracksAdded} ~${result.tracksUpdated} missing:${result.tracksMissing} corrupt:${result.tracksCorrupt}`
        );

        // A Lidarr import can bring a new artist: queue its enrichment now.
        if (source === "lidarr-webhook" && albumMbid) {
            try {
                const album = await prisma.album.findFirst({
                    where: { rgMbid: albumMbid },
                    include: { artist: true },
                });
                if (album?.artist && album.artist.enrichmentStatus === "pending") {
                    // The queue's jobId dedupes against the enrichment loop's own run.
                    const { artistQueue } = await import("../enrichmentQueues");
                    const jobId = `artist-${album.artist.id}`;
                    if (!(await artistQueue.getJob(jobId))) {
                        await artistQueue.add(
                            "enrich",
                            { artistId: album.artist.id, artistName: album.artist.name },
                            { jobId }
                        );
                        await prisma.artist.update({
                            where: { id: album.artist.id },
                            data: { enrichmentStatus: "enriching" },
                        });
                    }
                }
            } catch (error) {
                logger.error(`[ScanJob ${job.id}] Failed to queue artist enrichment:`, error);
            }
        }

        // The scan after a Discover batch's downloads builds its playlist.
        if (source === "discover-weekly-completion" && discoveryBatchId) {
            logger.debug(
                `[ScanJob ${job.id}] Building Discovery Weekly playlist for batch ${discoveryBatchId}`
            );
            try {
                const { discoverWeeklyService } = await import(
                    "../../services/discoverWeekly"
                );
                await discoverWeeklyService.buildFinalPlaylist(
                    discoveryBatchId
                );
                logger.debug(
                    `[ScanJob ${job.id}] Discovery Weekly playlist complete`
                );
            } catch (error) {
                logger.error(
                    `[ScanJob ${job.id}] Failed to build Discovery playlist:`,
                    (error as Error).message
                );
            }
        }

        // The scan after a Spotify import's downloads builds its playlist.
        if (source === "spotify-import" && spotifyImportJobId) {
            logger.debug(
                `[ScanJob ${job.id}] Building Spotify Import playlist for job ${spotifyImportJobId}`
            );
            try {
                const { playlistImportService } = await import(
                    "../../services/playlistImport"
                );
                await playlistImportService.buildPlaylistAfterScan(
                    spotifyImportJobId
                );
                logger.debug(
                    `[ScanJob ${job.id}] Spotify Import playlist complete`
                );
            } catch (error) {
                logger.error(
                    `[ScanJob ${job.id}] Failed to build Spotify Import playlist:`,
                    (error as Error).message
                );
            }
        }

        // Complete download jobs whose albums are now in the library.
        try {
            const { queueCleaner } = await import("../../jobs/queueCleaner");
            await queueCleaner.reconcileWithLocalLibrary();
        } catch (error) {
            logger.error(`[ScanJob ${job.id}] Failed to reconcile download jobs:`, (error as Error).message);
        }

        // Songs still waiting in imported and Discover playlists are matched again when the scan added or updated
        // songs, was asked for by hand, or followed a retried download.
        if (result.tracksAdded > 0 || result.tracksUpdated > 0 || manual || source?.startsWith("retry-")) {
            try {
                const { playlistImportService } = await import("../../services/playlistImport");
                const reconciled = await playlistImportService.reconcilePendingTracks();
                logger.debug(
                    `[ScanJob ${job.id}] Reconciled ${reconciled.tracksAdded} pending tracks to ${reconciled.playlistsUpdated} playlists`,
                );
            } catch (error) {
                logger.error(`[ScanJob ${job.id}] Failed to reconcile pending tracks:`, error);
            }
            try {
                const { discoverWeeklyService } = await import("../../services/discoverWeekly");
                const discoverResult = await discoverWeeklyService.reconcileDiscoveryTracks();
                if (discoverResult.tracksAdded > 0) {
                    logger.info(
                        `[SCAN] Discovery Weekly reconciliation: ${discoverResult.tracksAdded} tracks added across ${discoverResult.batchesChecked} batches`,
                    );
                }
            } catch (error) {
                logger.error("[SCAN] Discovery Weekly reconciliation failed:", error);
            }
        }

        return result;
    } catch (error) {
        logger.error(`[ScanJob ${job.id}] Scan failed:`, error);
        forgetOwnedIndex();
        // A scan that fails part-way has filed songs the next scan will skip, and its counts are lost with the throw,
        // so the scanner's own record decides: the marker moves when it changed a library song before failing (a client
        // re-lists once, never misses a change), and stays when it failed before filing anything or only filed
        // Discover's.
        if (scanner.libraryChanged) {
            await recordLibraryChange();
        }
        throw error;
    }
}
