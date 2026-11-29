/**
 * The stale-job cleanup settles download jobs through the download-job module: a stale job is cancelled with its
 * reason and tells the Discover batch it belongs to, so a batch that was waiting on it can finish.
 * Real database.
 */
import { prisma } from "../../utils/db";
import { staleJobCleanupService } from "../staleJobCleanup";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const USER = "stale_jobs_user";
const HOURS = 60 * 60 * 1000;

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
    const inBatch = await job("pending", 5 * 60 * 1000, { discoveryBatchId: batch.id });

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
