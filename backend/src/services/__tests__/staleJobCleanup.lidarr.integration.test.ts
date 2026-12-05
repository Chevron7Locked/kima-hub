/**
 * The admin's stale cleanup stops the Lidarr side of each job it ends, as a cancel does: the download leaves Lidarr's
 * queue with no blocklist or new search and the album is unmonitored, unless another active job still wants them.
 * What Lidarr will not let go of stays open owing the stop, for the stuck-work check. Real database; Lidarr answers
 * as it did in a recorded run, refusing when asked.
 */
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { staleJobCleanupService } from "../staleJobCleanup";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import { queueCleaner } from "../../jobs/queueCleaner";
import { useLidarr } from "../../__tests__/helpers/lidarrSettings";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const { unmonitored, removedFromQueue, replay } = useLidarrCancelScenario();

const USER = "zz-stale-lidarr-user";
const HOURS = 60 * 60 * 1000;
// A download in a stale week: past the week half's hour with no work, short of the job half's 2 h.
const IN_STALE_WEEK = 90 * 60 * 1000;
// The download and album the recorded Lidarr run queued.
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;
const QUEUE_DELETE = "/api/v1/queue/1154813163?removeFromClient=true&blocklist=false&skipRedownload=true";
const ON_LIDARR = { lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM };

const job = (status: string, ageMs: number, extra: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, type: "album", status, subject: "Brad Sucks - Guess Who's a Mess",
            createdAt: new Date(Date.now() - ageMs), startedAt: new Date(Date.now() - ageMs), metadata: {}, ...extra,
        },
    });

const staleBatch = (weekStart: string) =>
    prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date(weekStart), targetSongCount: 1, totalAlbums: 1,
            status: "downloading", createdAt: new Date(Date.now() - 2 * HOURS),
        },
    });

beforeAll(async () => {
    connectJobOwners();
    // `checkBatchCompletion` waits 60 s for Lidarr's import before it reads the batch again; this file tests Lidarr.
    downloadJobs.onOwnerSettled("discoverBatch", async () => undefined);
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterEach(async () => {
    // Drain the settle listeners before the spies come off, so none reaches a live check.
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("removes a stale job's download from Lidarr's queue and stops watching its album", async () => {
    const stale = await job("processing", 3 * HOURS, ON_LIDARR);

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).toContain(stale.id);
    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: stale.id } });
    expect(row).toMatchObject({ status: "failed", error: "Cleaned up as stale by user request" });
    expect(row.metadata).toMatchObject({ cancelled: true });
});

it("leaves Lidarr's download and album alone while another active job still wants the album", async () => {
    const stale = await job("processing", 3 * HOURS, ON_LIDARR);
    await job("pending", 60 * 1000, { lidarrAlbumId: LIDARR_ALBUM });

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).toContain(stale.id);
    expect(removedFromQueue()).toEqual([]);
    expect(unmonitored()).toEqual([]);
});

it("stops the Lidarr side of a stale Discover batch's jobs", async () => {
    const batch = await staleBatch("2026-09-07T00:00:00.000Z");
    const inBatch = await job("processing", IN_STALE_WEEK, { ...ON_LIDARR, discoveryBatchId: batch.id });

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.discoveryBatches.ids).toContain(batch.id);
    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: inBatch.id } });
    expect(row).toMatchObject({ status: "failed", error: "Parent batch cleaned up as stale" });
    expect(row.metadata).toMatchObject({ cancelled: true });
    expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("failed");
});

it("lets Lidarr go of an album when its stale jobs are split between a stale batch and the stale-by-age ones", async () => {
    const batch = await staleBatch("2026-09-21T00:00:00.000Z");
    await job("processing", IN_STALE_WEEK, { ...ON_LIDARR, discoveryBatchId: batch.id });
    await job("processing", 3 * HOURS, ON_LIDARR);

    await staleJobCleanupService.cleanupAll();

    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
});

it("leaves the download open, marked and uncounted, when Lidarr refuses the queue removal", async () => {
    const held = await job("processing", 3 * HOURS, ON_LIDARR);
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    replay().refuse("DELETE", "/api/v1/queue/");

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).not.toContain(held.id);
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
        status: "processing",
        metadata: { stopOwed: { reason: "Cleaned up as stale by user request", remove: false } },
    });
});

it("cancels the held download on the next stuck-work run, once Lidarr lets go", async () => {
    const held = await job("processing", 3 * HOURS, ON_LIDARR);
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    replay().refuse("DELETE", "/api/v1/queue/");
    await staleJobCleanupService.cleanupAll();
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
        status: "processing",
        metadata: { stopOwed: { reason: "Cleaned up as stale by user request", remove: false } },
    });

    replay().allow();
    await queueCleaner.recoverStuckWork();
    await downloadJobs.whenIdle();

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } });
    expect(row).toMatchObject({ status: "failed", error: "Cleaned up as stale by user request" });
    expect(row.metadata).not.toHaveProperty("stopOwed");
});

it("keeps a held week job its own reason through the same press, and cancels it on the stuck-work run", async () => {
    const batch = await staleBatch("2026-09-28T00:00:00.000Z");
    const held = await job("processing", 3 * HOURS, { ...ON_LIDARR, discoveryBatchId: batch.id });
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    replay().refuse("DELETE", "/api/v1/queue/");

    // The same cleanupAll: the batch half marks the stop, then the job half reads the still-active row from findStale.
    await staleJobCleanupService.cleanupAll();

    // The job half must not relabel the debt the batch half left.
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
        status: "processing",
        metadata: { stopOwed: { reason: "Parent batch cleaned up as stale", remove: false } },
    });

    replay().allow();
    await queueCleaner.recoverStuckWork();
    await downloadJobs.whenIdle();

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } });
    expect(row).toMatchObject({ status: "failed", error: "Parent batch cleaned up as stale" });
    expect(row.metadata).not.toHaveProperty("stopOwed");
});

it("leaves a download the person removed owing that remove, unmarked by the button and uncounted", async () => {
    const held = await job("processing", 3 * HOURS, {
        ...ON_LIDARR, metadata: { stopOwed: { reason: "Removed", remove: true } },
    });
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    replay().refuse("DELETE", "/api/v1/queue/");

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).not.toContain(held.id);
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
        status: "processing",
        metadata: { stopOwed: { reason: "Removed", remove: true } },
    });
});

it("leaves a removed download inside a stale batch owing that remove, unmarked by the batch half", async () => {
    const batch = await staleBatch("2026-10-05T00:00:00.000Z");
    const held = await job("processing", IN_STALE_WEEK, {
        ...ON_LIDARR, discoveryBatchId: batch.id,
        metadata: { stopOwed: { reason: "Removed", remove: true } },
    });
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    replay().refuse("DELETE", "/api/v1/queue/");

    const result = await staleJobCleanupService.cleanupAll();

    // The week still ends; the batch half reads the row's metadata and leaves its remove debt as the person left it.
    expect(result.discoveryBatches.ids).toContain(batch.id);
    expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
        status: "failed",
    });
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
        status: "processing",
        metadata: { stopOwed: { reason: "Removed", remove: true } },
    });
});

it("leaves the jobs open, owing the stop, when Lidarr cannot be reached", async () => {
    await useLidarr("http://127.0.0.1:9");
    const logged = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const batch = await staleBatch("2026-09-14T00:00:00.000Z");
    const inBatch = await job("processing", IN_STALE_WEEK, { lidarrAlbumId: 401, discoveryBatchId: batch.id });
    const stale = await job("processing", 3 * HOURS, { lidarrAlbumId: 400 });

    const result = await staleJobCleanupService.cleanupAll();

    // Neither half counts what Lidarr would not release; both jobs stay open owing their stop.
    expect(result.downloadJobs.ids).not.toContain(stale.id);
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({
        status: "processing",
        metadata: { stopOwed: { reason: "Cleaned up as stale by user request", remove: false } },
    });
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: inBatch.id } })).toMatchObject({
        status: "processing",
        metadata: { stopOwed: { reason: "Parent batch cleaned up as stale", remove: false } },
    });
    // The stale week still ends; its held download waits for the stuck-work check.
    expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("failed");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("album 400"));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("album 401"));
});
