import type { Job } from "bullmq";
import { logger } from "../../utils/logger";
import { discoverWeeklyService } from "../../services/discoverWeekly";
import { prisma } from "../../utils/db";
import { ACQUIRE_REFUSED, mayAcquire } from "../../utils/acquirePermission";
import {
    asFinalWhenRetryCannotHelp, GenerationRefused, generationOf, weekMadeBy, type WeeklyJobData,
} from "../../services/discovery/weeklyJob";

export interface DiscoverJobResult {
    success: boolean;
    /** Album downloads started; the playlist is built once they land and the scan finishes. */
    downloadsQueued: number;
    batchId?: string;
    error?: string;
}

export async function processDiscoverWeekly(
    job: Job<WeeklyJobData>
): Promise<DiscoverJobResult> {
    const { userId } = job.data;

    // Building the playlist downloads albums, so it follows the download rule whoever queued it (the button is
    // gated, but the weekly run queues every user who turned Discover on). A refused person is told why once, not
    // each week. A week this generation made already stands and its downloads go on, as a queued download's do.
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (!user) {
        logger.info(`[DiscoverJob ${job.id}] Skipped: no user ${userId}`);
        return { success: false, downloadsQueued: 0, error: "No such user" };
    }
    const generation = generationOf(job, { running: true });
    if (!(await mayAcquire(user)) && !(await weekMadeBy(generation))) {
        throw new GenerationRefused(ACQUIRE_REFUSED, { standing: true });
    }

    logger.debug(`[DiscoverJob ${job.id}] Generating Discover Weekly for user ${userId}`);
    await job.updateProgress(10);
    try {
        // generatePlaylist answers made or cancelled, or throws; the batch's progress reaches the page from
        // checkBatchCompletion.
        const result = await discoverWeeklyService.generatePlaylist(generation);
        await job.updateProgress(100);
        // A cancel stopped it before it made a week: answered, not thrown, so BullMQ does not run it again.
        if (result.cancelled) {
            logger.info(`[DiscoverJob ${job.id}] Cancelled by ${userId} before the week was made`);
            return { success: false, downloadsQueued: 0, error: "Cancelled by user" };
        }
        logger.debug(`[DiscoverJob ${job.id}] ${result.downloadsQueued} album downloads queued (batch ${result.batchId})`);
        return { success: result.success, downloadsQueued: result.downloadsQueued, batchId: result.batchId };
    } catch (error) {
        // Thrown on so BullMQ records the failure and retries, unless a later try would fail the same way
        // (`asFinalWhenRetryCannotHelp`). Logged first: a final one keeps only the person's reason.
        logger.error(`[DiscoverJob ${job.id}] Generation failed:`, error);
        throw asFinalWhenRetryCannotHelp(error);
    }
}
