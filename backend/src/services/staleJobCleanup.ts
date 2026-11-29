import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { queues } from "../workers/queues";
import * as downloadJobs from "./downloads/jobs";
import { failImportJob } from "./playlistImport";
import { simpleDownloadManager } from "./simpleDownloadManager";

const STALE_THRESHOLDS = {
    discoveryBatch: 60 * 60 * 1000, // 1 hour
    spotifyImportJob: 2 * 60 * 60 * 1000, // 2 hours
    bullQueueRetention: 7 * 24 * 60 * 60 * 1000, // 7 days
};

interface CleanupResult {
    discoveryBatches: { cleaned: number; ids: string[] };
    downloadJobs: { cleaned: number; ids: string[] };
    spotifyImportJobs: { cleaned: number; ids: string[] };
    bullQueues: { cleaned: number; queues: string[] };
    totalCleaned: number;
}

class StaleJobCleanupService {
    async cleanupAll(): Promise<CleanupResult> {
        logger.debug("[STALE-CLEANUP] Starting on-demand cleanup...");

        // The batch half runs first: a job it ends is no longer active when the job half asks Lidarr whether another
        // job still wants an album, so two stale jobs on one album, one in each half, do not keep it for each other.
        const [{ discoveryBatches, downloadJobs }, spotifyImportJobs, bullQueues] = await Promise.all([
            this.cleanupDiscoveryBatches().then(async (discoveryBatches) => ({
                discoveryBatches,
                downloadJobs: await this.cleanupDownloadJobs(),
            })),
            this.cleanupSpotifyImportJobs(),
            this.cleanupBullQueues(),
        ]);

        const totalCleaned =
            discoveryBatches.cleaned +
            downloadJobs.cleaned +
            spotifyImportJobs.cleaned +
            bullQueues.cleaned;

        logger.debug(`[STALE-CLEANUP] Complete. Total cleaned: ${totalCleaned}`);

        return {
            discoveryBatches,
            downloadJobs,
            spotifyImportJobs,
            bullQueues,
            totalCleaned,
        };
    }

    private async cleanupDiscoveryBatches() {
        const cutoff = new Date(Date.now() - STALE_THRESHOLDS.discoveryBatch);

        const staleBatches = await prisma.discoveryBatch.findMany({
            where: {
                status: { in: ["downloading", "scanning"] },
                createdAt: { lt: cutoff },
            },
            select: { id: true },
        });

        if (staleBatches.length === 0) {
            return { cleaned: 0, ids: [] };
        }

        const ids = staleBatches.map((b) => b.id);
        logger.debug(
            `[STALE-CLEANUP] Cleaning ${
                ids.length
            } discovery batches: ${ids.join(", ")}`
        );

        await prisma.discoveryBatch.updateMany({
            where: { id: { in: ids } },
            data: {
                status: "failed",
                errorMessage: "Cleaned up as stale by user request",
            },
        });

        const batchJobs = await prisma.downloadJob.findMany({
            where: {
                discoveryBatchId: { in: ids },
                status: { in: downloadJobs.ACTIVE_STATUSES },
            },
            select: { id: true, status: true, lidarrRef: true, lidarrAlbumId: true, targetMbid: true },
        });
        await this.cancelWithLidarr(batchJobs, "Parent batch cleaned up as stale");

        return { cleaned: ids.length, ids };
    }

    private async cleanupDownloadJobs() {
        const staleJobs = await downloadJobs.findStale();

        if (staleJobs.length === 0) {
            return { cleaned: 0, ids: [] };
        }

        logger.debug(`[STALE-CLEANUP] Cleaning ${staleJobs.length} download jobs`);

        const settled = await this.cancelWithLidarr(staleJobs, "Cleaned up as stale by user request");
        const ids = settled.map((j) => j.id);

        return { cleaned: ids.length, ids };
    }

    // Cancels the jobs: Lidarr lets go of their downloads and albums (the manager logs a Lidarr it cannot reach), then
    // they end with the reason, which tells each job's batch and import so one waiting on them can finish.
    private async cancelWithLidarr(jobs: downloadJobs.CancellableJob[], reason: string) {
        await simpleDownloadManager.cancelJobs(jobs);
        return downloadJobs.cancel(jobs, reason);
    }

    private async cleanupSpotifyImportJobs() {
        const cutoff = new Date(Date.now() - STALE_THRESHOLDS.spotifyImportJob);

        const staleJobs = await prisma.spotifyImportJob.findMany({
            where: {
                status: {
                    in: [
                        "pending",
                        "fetching",
                        "downloading",
                        "scanning",
                        "creating_playlist",
                    ],
                },
                createdAt: { lt: cutoff },
            },
            select: { id: true },
        });

        if (staleJobs.length === 0) {
            return { cleaned: 0, ids: [] };
        }

        logger.debug(
            `[STALE-CLEANUP] Cleaning ${staleJobs.length} Spotify import jobs`
        );

        // Each failure tells the person's import page; an import that closed since the read keeps its outcome. One that
        // throws is logged and left for the next cleanup, so the rest are still failed.
        const ids: string[] = [];
        for (const { id } of staleJobs) {
            try {
                if (await failImportJob(id, "Cleaned up as stale by user request")) ids.push(id);
            } catch (err) {
                logger.error(`[STALE-CLEANUP] Could not clean up import ${id}:`, err);
            }
        }

        return { cleaned: ids.length, ids };
    }

    private async cleanupBullQueues() {
        const retentionMs = STALE_THRESHOLDS.bullQueueRetention;
        let totalCleaned = 0;
        const cleanedQueues: string[] = [];

        for (const queue of queues) {
            try {
                const completedCleaned = await queue.clean(
                    retentionMs,
                    1000,
                    "completed"
                );
                const failedCleaned = await queue.clean(retentionMs, 1000, "failed");

                const queueCleaned =
                    completedCleaned.length + failedCleaned.length;
                if (queueCleaned > 0) {
                    logger.debug(
                        `[STALE-CLEANUP] Cleaned ${queueCleaned} jobs from ${queue.name}`
                    );
                    totalCleaned += queueCleaned;
                    cleanedQueues.push(queue.name);
                }
            } catch (error) {
                logger.error(
                    `[STALE-CLEANUP] Error cleaning queue ${queue.name}:`,
                    error
                );
            }
        }

        return { cleaned: totalCleaned, queues: cleanedQueues };
    }
}

export const staleJobCleanupService = new StaleJobCleanupService();
