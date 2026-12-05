/**
 * The stale-job cleanup settles download jobs through the download-job module: a stale job is cancelled with its
 * reason and tells the Discover batch it belongs to, so a batch that was waiting on it can finish.
 * Real database.
 */
import { prisma } from "../../utils/db";
import { staleJobCleanupService } from "../staleJobCleanup";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import * as batchUpdate from "../discovery/optimisticBatchUpdate";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { logger } from "../../utils/logger";

jest.setTimeout(30_000);

const USER = "stale_jobs_user";
const HOURS = 60 * 60 * 1000;
const MINUTES = 60 * 1000;
// A download in a stale week: past the week half's hour with no work, short of the job half's 2 h.
const IN_STALE_WEEK = 90 * 60 * 1000;

beforeAll(async () => {
    connectJobOwners();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

const job = (status: string, ageMs: number, extra: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, type: "album", status, subject: "Brad Sucks - Guess Who's a Mess",
            createdAt: new Date(Date.now() - ageMs),
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who's a Mess", downloadType: "discovery" },
            ...extra,
        },
    });

it("cancels a stale download job with its reason and leaves a recent one running", async () => {
    const stale = await job("processing", 3 * HOURS);
    const recent = await job("processing", 10 * 60 * 1000);

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).toContain(stale.id);
    expect(result.downloadJobs.ids).not.toContain(recent.id);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: stale.id } });
    expect(row).toMatchObject({ status: "failed", error: "Cleaned up as stale by user request" });
    expect(row.completedAt).not.toBeNull();
    expect(row.metadata).toMatchObject({ cancelled: true });
    expect(row.metadata).toHaveProperty("failedAt");
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: recent.id } })).status).toBe("processing");
});

it("tells the batch of a stale job, so a batch that was waiting on it moves on, counting it cancelled", async () => {
    const batch = await prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date("2026-10-12T00:00:00.000Z"), targetSongCount: 2, totalAlbums: 2,
            status: "downloading",
        },
    });
    await job("completed", 3 * HOURS, { discoveryBatchId: batch.id });
    await job("processing", 3 * HOURS, { discoveryBatchId: batch.id });

    await staleJobCleanupService.cleanupAll();
    await downloadJobs.whenIdle();

    expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
        status: "scanning", completedAlbums: 1, failedAlbums: 0,
    });
});

it("cancels the jobs of a stale batch with its reason", async () => {
    const batch = await prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date("2026-10-19T00:00:00.000Z"), targetSongCount: 2, totalAlbums: 2,
            status: "downloading", createdAt: new Date(Date.now() - 2 * HOURS),
        },
    });
    const inBatch = await job("pending", IN_STALE_WEEK, { discoveryBatchId: batch.id });

    await staleJobCleanupService.cleanupAll();
    await downloadJobs.whenIdle();

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: inBatch.id } });
    expect(row).toMatchObject({ status: "failed", error: "Parent batch cleaned up as stale" });
    expect(row.metadata).toHaveProperty("failedAt");
    expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("failed");
});

it("times a download from when it started, not from when it was asked for", async () => {
    const justStarted = await job("processing", 3 * HOURS, { startedAt: new Date(Date.now() - 60 * 1000) });
    const longRunning = await job("processing", 4 * HOURS, { startedAt: new Date(Date.now() - 3 * HOURS) });

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).not.toContain(justStarted.id);
    expect(result.downloadJobs.ids).toContain(longRunning.id);
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: justStarted.id } })).status).toBe("processing");
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: longRunning.id } })).toMatchObject({
        status: "failed", error: "Cleaned up as stale by user request",
    });
});

it("leaves a manual Soulseek download waiting its turn, and still cleans an album job left pending", async () => {
    const waiting = await job("pending", 3 * HOURS, {
        type: downloadJobs.MANUAL_SOULSEEK_TYPE, subject: "Brad Sucks - Overreacting.mp3",
        targetMbid: "soulseek:stale-test-peer/Overreacting.mp3",
    });
    const pendingAlbum = await job("pending", 3 * HOURS);

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).not.toContain(waiting.id);
    expect(result.downloadJobs.ids).toContain(pendingAlbum.id);
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe("pending");
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: pendingAlbum.id } })).status).toBe("failed");
});

it("still cleans stale download jobs when the batch half throws, and leaves the batch for the next cleanup", async () => {
    const batch = await prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date("2026-10-26T00:00:00.000Z"), targetSongCount: 2, totalAlbums: 2,
            status: "downloading", createdAt: new Date(Date.now() - 2 * HOURS),
        },
    });
    const inBatch = await job("processing", IN_STALE_WEEK, { discoveryBatchId: batch.id });
    const stale = await job("processing", 3 * HOURS);
    // The batch half's first read is its candidate weeks; no other half reads weeks before it.
    const readWeeks = jest.spyOn(prisma.discoveryBatch, "findMany").mockRejectedValueOnce(new Error("database gone"));
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});

    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.discoveryBatches).toEqual({ cleaned: 0, ids: [] });
        expect(result.downloadJobs.ids).toContain(stale.id);
        expect(result.totalCleaned).toBe(result.downloadJobs.cleaned + result.spotifyImportJobs.cleaned
            + result.bullQueues.cleaned);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("discovery batches"), expect.anything());
        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("downloading");
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: inBatch.id } })).status).toBe("processing");
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: stale.id } })).status).toBe("failed");

        await downloadJobs.whenIdle();
        readWeeks.mockRestore();
        const next = await staleJobCleanupService.cleanupAll();
        await downloadJobs.whenIdle();

        expect(next.discoveryBatches.ids).toContain(batch.id);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "failed", errorMessage: "Cleaned up as stale by user request",
        });
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: inBatch.id } })).toMatchObject({
            status: "failed", error: "Parent batch cleaned up as stale",
        });
    } finally {
        await downloadJobs.whenIdle();
        readWeeks.mockRestore();
        logged.mockRestore();
    }
});

let week = 0;
// A Discover week of its own Monday, made `ageMs` ago.
const discoverWeek = (status: string, ageMs: number, extra: Record<string, unknown> = {}) =>
    prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date(Date.UTC(2027, 0, 4 + 7 * week++)), targetSongCount: 2, totalAlbums: 2,
            status, createdAt: new Date(Date.now() - ageMs), ...extra,
        },
    });
const weekStatus = async (id: string) => (await prisma.discoveryBatch.findUniqueOrThrow({ where: { id } })).status;
// A stale week made `ageMs` ago, holding one download asked for 90 minutes ago, so its ending stops at Lidarr.
const staleWeekWithDownload = async (ageMs: number) => {
    const week = await discoverWeek("downloading", ageMs);
    return { week, download: await job("pending", 90 * MINUTES, { discoveryBatchId: week.id }) };
};
// Runs `during` once, as the download stop reaching `jobId` begins, then stops for real.
const duringStopOf = (jobId: string, during: () => Promise<unknown>) => {
    const realStop = simpleDownloadManager.stopAtLidarr.bind(simpleDownloadManager);
    let ran = false;
    return jest.spyOn(simpleDownloadManager, "stopAtLidarr").mockImplementation(async (jobs, ...rest) => {
        if (!ran && jobs.some((j) => j.id === jobId)) {
            ran = true;
            await during();
        }
        return realStop(jobs, ...rest);
    });
};

it("does not count a stale week whose ending threw, and leaves it running for the next cleanup", async () => {
    const throws = await discoverWeek("downloading", 2 * HOURS);
    const fails = await discoverWeek("downloading", 2 * HOURS);
    // The ending's transaction throws at its lock; its tail never runs.
    const realLock = batchUpdate.lockBatch;
    const lock = jest.spyOn(batchUpdate, "lockBatch").mockImplementation((tx, id) =>
        id === throws.id ? Promise.reject(new Error("database gone")) : realLock(tx, id));
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});

    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.discoveryBatches.ids).toContain(fails.id);
        expect(result.discoveryBatches.ids).not.toContain(throws.id);
        expect(result.discoveryBatches.cleaned).toBe(result.discoveryBatches.ids.length);
        expect(await weekStatus(throws.id)).toBe("downloading");
        expect(await weekStatus(fails.id)).toBe("failed");
    } finally {
        lock.mockRestore();
        logged.mockRestore();
    }
});

it("does not count a stale scanning week its playlist build completed before the cleanup reached it", async () => {
    const earlier = await staleWeekWithDownload(3 * HOURS);
    const built = await discoverWeek("scanning", 2 * HOURS, { scanStartedAt: new Date(Date.now() - 2 * HOURS) });
    const stop = duringStopOf(earlier.download.id, () => prisma.discoveryBatch.updateMany({
        where: { id: built.id, status: "scanning" },
        data: { status: "completed", finalSongCount: 3, completedAt: new Date() },
    }));

    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.discoveryBatches.ids).toContain(earlier.week.id);
        expect(result.discoveryBatches.ids).not.toContain(built.id);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: built.id } })).toMatchObject({
            status: "completed", finalSongCount: 3, errorMessage: null,
        });
    } finally {
        stop.mockRestore();
    }
});

it("leaves a week made 2 h ago alone while a download in it started 5 minutes ago", async () => {
    const busy = await discoverWeek("downloading", 2 * HOURS);
    const fresh = await job("processing", 2 * HOURS, {
        discoveryBatchId: busy.id, startedAt: new Date(Date.now() - 5 * MINUTES),
    });

    const result = await staleJobCleanupService.cleanupAll();
    await downloadJobs.whenIdle();

    expect(result.discoveryBatches.ids).not.toContain(busy.id);
    expect(await weekStatus(busy.id)).toBe("downloading");
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: fresh.id } })).toMatchObject({
        status: "processing", error: null,
    });
});

it("fails a week made 2 h ago whose newest download started 90 minutes ago, cancelling its downloads", async () => {
    const idle = await discoverWeek("downloading", 2 * HOURS);
    const older = await job("processing", 2 * HOURS, {
        discoveryBatchId: idle.id, startedAt: new Date(Date.now() - 100 * MINUTES),
    });
    const newest = await job("pending", 90 * MINUTES, { discoveryBatchId: idle.id });

    const result = await staleJobCleanupService.cleanupAll();
    await downloadJobs.whenIdle();

    expect(result.discoveryBatches.ids).toContain(idle.id);
    expect(await weekStatus(idle.id)).toBe("failed");
    for (const { id } of [older, newest]) {
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).toMatchObject({
            status: "failed", error: "Parent batch cleaned up as stale",
        });
    }
});

it("leaves a scanning week made 2 h ago alone while its scan started 5 minutes ago", async () => {
    const scanning = await discoverWeek("scanning", 2 * HOURS, { scanStartedAt: new Date(Date.now() - 5 * MINUTES) });

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.discoveryBatches.ids).not.toContain(scanning.id);
    expect(await weekStatus(scanning.id)).toBe("scanning");
});

it("does not count a stale week another writer failed before the cleanup reached it", async () => {
    const earlier = await staleWeekWithDownload(3 * HOURS);
    const ended = await discoverWeek("downloading", 2 * HOURS);
    // The week's own completion check writes it failed during the earlier week's ending.
    const stop = duringStopOf(earlier.download.id, () => prisma.discoveryBatch.updateMany({
        where: { id: ended.id, status: "downloading" },
        data: { status: "failed", errorMessage: "All downloads failed", completedAt: new Date() },
    }));

    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.discoveryBatches.ids).toContain(earlier.week.id);
        expect(result.discoveryBatches.ids).not.toContain(ended.id);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: ended.id } })).toMatchObject({
            status: "failed", errorMessage: "All downloads failed",
        });
    } finally {
        stop.mockRestore();
    }
});

it("keeps a stale week a tray retry gave new work while an earlier week was ending", async () => {
    const earlier = await staleWeekWithDownload(3 * HOURS);
    const retried = await discoverWeek("downloading", 2 * HOURS);
    const failedJob = await job("failed", 2 * HOURS, { discoveryBatchId: retried.id });
    let replacement: { id: string } | undefined;
    const stop = duringStopOf(earlier.download.id, async () => {
        const outcome = await downloadJobs.retryOnce(failedJob, null, (tx) => tx.downloadJob.create({
            data: {
                userId: USER, type: "album", status: "pending", subject: "Brad Sucks - Out of It",
                discoveryBatchId: retried.id, metadata: { artistName: "Brad Sucks", albumTitle: "Out of It" },
            },
        }));
        if ("replacement" in outcome) replacement = outcome.replacement;
    });

    try {
        const result = await staleJobCleanupService.cleanupAll();
        await downloadJobs.whenIdle();

        expect(replacement).toBeDefined();
        expect(result.discoveryBatches.ids).toContain(earlier.week.id);
        expect(result.discoveryBatches.ids).not.toContain(retried.id);
        expect(await weekStatus(retried.id)).toBe("downloading");
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: replacement!.id } })).toMatchObject({
            status: "pending", error: null,
        });
    } finally {
        stop.mockRestore();
    }
});

it("keeps a stale week that moved to scanning while an earlier week was ending", async () => {
    const earlier = await staleWeekWithDownload(3 * HOURS);
    const moved = await discoverWeek("downloading", 2 * HOURS);
    const stop = duringStopOf(earlier.download.id, () => prisma.discoveryBatch.updateMany({
        where: { id: moved.id, status: "downloading" },
        data: { status: "scanning", scanStartedAt: new Date() },
    }));

    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.discoveryBatches.ids).toContain(earlier.week.id);
        expect(result.discoveryBatches.ids).not.toContain(moved.id);
        expect(await weekStatus(moved.id)).toBe("scanning");
    } finally {
        stop.mockRestore();
    }
});

it("fails a stale week before it stops the week's downloads", async () => {
    const stale = await staleWeekWithDownload(2 * HOURS);
    let statusDuringStop: string | undefined;
    const stop = duringStopOf(stale.download.id, async () => {
        statusDuringStop = await weekStatus(stale.week.id);
    });

    try {
        const result = await staleJobCleanupService.cleanupAll();
        await downloadJobs.whenIdle();

        expect(result.discoveryBatches.ids).toContain(stale.week.id);
        expect(statusDuringStop).toBe("failed");
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: stale.download.id } })).toMatchObject({
            status: "failed", error: "Parent batch cleaned up as stale",
        });
    } finally {
        stop.mockRestore();
    }
});
