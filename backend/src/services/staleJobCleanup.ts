import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { importStillQueued, queues } from "../workers/queues";
import { discoverWeeklyService } from "./discoverWeekly";
import { RUNNING_BATCH_STATUSES } from "./discovery/optimisticBatchUpdate";
import * as downloadJobs from "./downloads/jobs";
import { failImportJob } from "./playlistImport";
import { simpleDownloadManager } from "./simpleDownloadManager";

const STALE_THRESHOLDS = {
    discoveryBatch: 60 * 60 * 1000, // 1 hour
    spotifyImportIdle: 2 * 60 * 60 * 1000, // 2 hours with no write
    bullQueueRetention: 7 * 24 * 60 * 60 * 1000, // 7 days
};

interface CleanupResult {
    discoveryBatches: { cleaned: number; ids: string[] };
    downloadJobs: { cleaned: number; ids: string[] };
    spotifyImportJobs: { cleaned: number; ids: string[] };
    bullQueues: { cleaned: number; queues: string[] };
    totalCleaned: number;
}

// Each half stands on its own: one that throws is logged naming it, counts as nothing and is left for the next
// cleanup, and the other halves' work is still reported.
async function halfOrNothing<T>(half: string, work: Promise<T>, none: T): Promise<T> {
    try {
        return await work;
    } catch (err) {
        logger.error(`[STALE-CLEANUP] Could not clean up ${half}; left for the next cleanup:`, err);
        return none;
    }
}

const nothingCleaned = () => ({ cleaned: 0, ids: [] as string[] });

class StaleJobCleanupService {
    async cleanupAll(): Promise<CleanupResult> {
        logger.debug("[STALE-CLEANUP] Starting on-demand cleanup...");

        // The batch half runs first: a job it settles is no longer active when the job half asks Lidarr whether
        // another job still wants the album. Of a pair sharing one album, the one asked while the twin is still
        // active ends cancelled and the other, if Lidarr holds it, stays open owing its stop; that retry stops
        // the shared download for both.
        const [{ discoveryBatches, downloadJobs }, spotifyImportJobs, bullQueues] = await Promise.all([
            halfOrNothing("discovery batches", this.cleanupDiscoveryBatches(), nothingCleaned())
                .then(async (discoveryBatches) => ({
                    discoveryBatches,
                    downloadJobs: await halfOrNothing("download jobs", this.cleanupDownloadJobs(), nothingCleaned()),
                })),
            halfOrNothing("Spotify imports", this.cleanupSpotifyImportJobs(), nothingCleaned()),
            halfOrNothing("queues", this.cleanupBullQueues(), { cleaned: 0, queues: [] }),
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

        // Candidates only: a running week made before the cutoff. Whether it is still idle is asked by its ending,
        // under its row lock, oldest first. The stuck-week sweep keeps its 2 h limit.
        const candidates = await prisma.discoveryBatch.findMany({
            where: { status: { in: RUNNING_BATCH_STATUSES }, createdAt: { lt: cutoff } },
            select: { id: true },
            orderBy: { createdAt: "asc" },
        });

        if (candidates.length === 0) {
            return { cleaned: 0, ids: [] };
        }

        logger.debug(`[STALE-CLEANUP] Checking ${candidates.length} discovery batches`);

        // A week counts only when this ending took it: idle at its lock, failed, then its downloads stopped (ticket
        // 108). One another writer ended first keeps that, uncounted. A throw from the lock, the re-read or the failed
        // write leaves the week running, logged and uncounted, and the rest still go on.
        const cleanedIds: string[] = [];
        for (const { id } of candidates) {
            try {
                if (await discoverWeeklyService.failIdleWeek(id, STALE_THRESHOLDS.discoveryBatch, {
                    week: "Cleaned up as stale by user request",
                    downloads: "Parent batch cleaned up as stale",
                })) {
                    cleanedIds.push(id);
                }
            } catch (err) {
                logger.error(`[STALE-CLEANUP] Could not fail discovery batch ${id}:`, err);
            }
        }

        return { cleaned: cleanedIds.length, ids: cleanedIds };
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

    // Cancels the jobs through the download manager's `stopAtLidarr`: those Lidarr releases end with the reason,
    // which tells each job's batch and import so one waiting on them can finish. What Lidarr still holds stays
    // open owing its stop, uncounted, for the stuck-work check to run again once Lidarr lets go.
    private async cancelWithLidarr(jobs: downloadJobs.StoppableJob[], reason: string) {
        // A row already owing a stop (a person's remove, a cancel, an earlier press) keeps that debt and its
        // outcome: asking again would relabel it to this reason and mode. The stuck-work check runs the debt.
        const unowed = jobs.filter((j) => !downloadJobs.stopOwedOf(j));
        const { letGo } = await simpleDownloadManager.stopAtLidarr(unowed, { reason, remove: false });
        return letGo;
    }

    private async cleanupSpotifyImportJobs() {
        const cutoff = new Date(Date.now() - STALE_THRESHOLDS.spotifyImportIdle);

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
                // Prisma stamps `@updatedAt` on every write to an import, so an old one still making progress is kept.
                updatedAt: { lt: cutoff },
            },
            select: { id: true, status: true },
        });

        if (staleJobs.length === 0) {
            return { cleaned: 0, ids: [] };
        }

        logger.debug(
            `[STALE-CLEANUP] Checking ${staleJobs.length} idle Spotify import jobs`
        );

        // A pending import the queue still holds is waiting its turn, not stale. Each failure tells the person's import
        // page; an import that closed since the read keeps its outcome. One that throws is logged and left for the next
        // cleanup, so the rest are still failed.
        const ids: string[] = [];
        for (const { id, status } of staleJobs) {
            try {
                if (status === "pending" && await importStillQueued(id)) continue;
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
