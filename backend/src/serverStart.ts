/**
 * What the server does before it listens, in order: connect the download-job owners (a settled job tells its Discover
 * batch or import through them), check PostgreSQL and Redis (either failing exits the process), reset the admin
 * password when `ADMIN_RESET_PASSWORD` is set, then fail the downloads the stopped process was running, before any
 * request can open a job. A sweep that throws is tried once more after a short pause (not once a shutdown has begun),
 * then logged, and start goes on.
 *
 * `listen` is called last, unless a stop signal during these began the shutdown, which had no server to close.
 */

import { config } from "./config";
import { redisClient, waitForRedisReady } from "./utils/redis";
import { prisma } from "./utils/db";
import { logger } from "./utils/logger";
import { connectJobOwners } from "./services/downloads/owners";
import * as downloadJobs from "./services/downloads/jobs";
import { removeInterruptedPartFiles } from "./services/downloads/manualSoulseek";
import { resetAdminPassword } from "./services/users/accounts";

export async function startServer(
    listen: () => void | Promise<void>,
    shutdownHasBegun: () => boolean,
): Promise<void> {
    connectJobOwners();
    await checkPostgresConnection();
    await checkRedisConnection();
    await checkPasswordReset();
    await failInterruptedDownloads(shutdownHasBegun);
    if (shutdownHasBegun()) return;
    await listen();
}

async function checkPostgresConnection() {
    try {
        await prisma.$queryRaw`SELECT 1`;
        logger.debug("✓ PostgreSQL connection verified");
    } catch (error) {
        logger.error("✗ PostgreSQL connection failed:", {
            error: error instanceof Error ? error.message : String(error),
            databaseUrl: config.databaseUrl?.replace(/:[^:@]+@/, ":***@"), // Hide password
        });
        logger.error("Unable to connect to PostgreSQL. Please ensure:");
        logger.error("  1. PostgreSQL is running on the correct port (default: 5433)");
        logger.error("  2. DATABASE_URL in .env is correct");
        logger.error("  3. Database credentials are valid");
        process.exit(1);
    }
}

async function checkRedisConnection() {
    try {
        await waitForRedisReady();

        // Ready is necessary but not sufficient: ask for a round trip.
        await redisClient.ping();
        logger.debug("✓ Redis connection verified");
    } catch (error) {
        logger.error("✗ Redis connection failed:", {
            error: error instanceof Error ? error.message : String(error),
            redisUrl: config.redisUrl?.replace(/:[^:@]+@/, ":***@"), // Hide password if any
        });
        logger.error("Unable to connect to Redis. Please ensure:");
        logger.error("  1. Redis is running on the correct port (default: 6380)");
        logger.error("  2. REDIS_URL in .env is correct");
        process.exit(1);
    }
}

async function checkPasswordReset() {
    const resetPassword = process.env.ADMIN_RESET_PASSWORD;
    if (!resetPassword) return;
    await resetAdminPassword(resetPassword);
}

/** How long the sweep waits before its one retry, so a passing database blip can clear. */
const SWEEP_RETRY_DELAY_MS = 2_000;

async function failInterruptedDownloads(shutdownHasBegun: () => boolean) {
    try {
        const failed = await failInterruptedRetryingOnce(shutdownHasBegun);
        if (failed.length > 0) logger.info(`[STARTUP] Failed ${failed.length} download(s) stopped by the restart`);
        await removeInterruptedPartFiles(failed);
    } catch (error) {
        logger.error("[STARTUP] Could not fail the downloads stopped by the restart:", error);
    }
}

// Left unfailed, the downloads would read as running until `failStalled` takes them (`STALLED_AFTER_MS`). A stop
// signal during the pause has begun closing the database, so the retry is skipped.
async function failInterruptedRetryingOnce(shutdownHasBegun: () => boolean): Promise<downloadJobs.SettledJob[]> {
    try {
        return await downloadJobs.failInterrupted();
    } catch (error) {
        logger.warn("[STARTUP] Could not fail the downloads stopped by the restart; trying once more:", error);
        await new Promise((resolve) => setTimeout(resolve, SWEEP_RETRY_DELAY_MS));
        if (shutdownHasBegun()) return [];
        return downloadJobs.failInterrupted();
    }
}
