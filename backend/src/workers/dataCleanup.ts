/**
 * Daily at 2 AM: delete completed or failed download jobs after 30 days (unless one still owes a stop at Lidarr) and
 * completed discovery batches after 60 (unless a job of one is still active, owes a stop or settled within those 60
 * days). A delete that fails is logged and counts none; the other still runs.
 * Webhook events age out in webhookEventStore.cleanupOldEvents, not here.
 */

import { logger } from "../utils/logger";
import * as downloadJobs from "../services/downloads/jobs";
import cron, { ScheduledTask } from "node-cron";

let cronTask: ScheduledTask | null = null;

const RETENTION_DAYS = {
    downloadJobs: 30,
    discoveryBatches: 60,
};

async function cleanupDownloadJobs(): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - RETENTION_DAYS.downloadJobs);

    return downloadJobs.deleteSettledBefore(cutoffDate);
}

async function cleanupDiscoveryBatches(): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - RETENTION_DAYS.discoveryBatches);

    return downloadJobs.deleteIdleWeeksBefore(cutoffDate);
}

export function startDataCleanupCron() {
    const schedule = "0 2 * * *";

    logger.debug(
        `Scheduling data cleanup to run: ${schedule} (daily at 2 AM)`
    );

    cronTask = cron.schedule(schedule, async () => {
        logger.debug("[DataCleanup] Triggered");

        try {
            const { downloadJobs, discoveryBatches, total } = await runDataCleanup();
            logger.debug(
                `   Cleaned up ${downloadJobs} old download job(s) (>${RETENTION_DAYS.downloadJobs} days)`
            );
            logger.debug(
                `   Cleaned up ${discoveryBatches} old discovery batch(es) (>${RETENTION_DAYS.discoveryBatches} days)`
            );

            if (total > 0) {
                logger.debug(`   Total records cleaned: ${total}`);
            } else {
                logger.debug(`   No old records to clean up`);
            }
        } catch (error) {
            logger.error(` Data cleanup cron error:`, error);
        }
    });

    logger.debug("Data cleanup cron scheduler started");
}

export function stopDataCleanupCron() {
    if (cronTask) {
        cronTask.stop();
        cronTask = null;
        logger.debug("Data cleanup cron scheduler stopped");
    }
}

/** One delete, on its own: a failure is logged and counts none, so the deletes after it still run. */
async function runStep(rows: string, step: () => Promise<number>): Promise<number> {
    try {
        return await step();
    } catch (error) {
        logger.error(`[DataCleanup] Deleting old ${rows} failed:`, error);
        return 0;
    }
}

/** Delete every expired row from the two tables and report how many went from each. */
export async function runDataCleanup(): Promise<{
    downloadJobs: number;
    discoveryBatches: number;
    total: number;
}> {
    const jobsDeleted = await runStep("download jobs", cleanupDownloadJobs);
    const batchesDeleted = await runStep("discovery batches", cleanupDiscoveryBatches);

    return {
        downloadJobs: jobsDeleted,
        discoveryBatches: batchesDeleted,
        total: jobsDeleted + batchesDeleted,
    };
}
