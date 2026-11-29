/**
 * The admin's stale cleanup stops the Lidarr side of each job it ends, as a cancel does: the download leaves Lidarr's
 * queue with no blocklist or new search and the album is unmonitored, unless another active job still wants them.
 * Real database; Lidarr answers as it did in a recorded run.
 */
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { staleJobCleanupService } from "../staleJobCleanup";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import { useLidarr } from "../../__tests__/helpers/lidarrSettings";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const { unmonitored, removedFromQueue } = useLidarrCancelScenario();

const USER = "zz-stale-lidarr-user";
const HOURS = 60 * 60 * 1000;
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
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterEach(async () => {
    jest.restoreAllMocks();
    await downloadJobs.whenIdle();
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
    const inBatch = await job("processing", 5 * 60 * 1000, { ...ON_LIDARR, discoveryBatchId: batch.id });

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.discoveryBatches.ids).toContain(batch.id);
    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: inBatch.id } });
    expect(row).toMatchObject({ status: "failed", error: "Parent batch cleaned up as stale" });
    expect(row.metadata).toMatchObject({ cancelled: true });
});

it("lets Lidarr go of an album when its stale jobs are split between a stale batch and the stale-by-age ones", async () => {
    const batch = await staleBatch("2026-09-21T00:00:00.000Z");
    await job("processing", 5 * 60 * 1000, { ...ON_LIDARR, discoveryBatchId: batch.id });
    await job("processing", 3 * HOURS, ON_LIDARR);

    await staleJobCleanupService.cleanupAll();

    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
});

it("still ends the jobs, logging the failure, when Lidarr cannot be reached", async () => {
    await useLidarr("http://127.0.0.1:9");
    const logged = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const batch = await staleBatch("2026-09-14T00:00:00.000Z");
    const inBatch = await job("processing", 5 * 60 * 1000, { lidarrAlbumId: 401, discoveryBatchId: batch.id });
    const stale = await job("processing", 3 * HOURS, { lidarrAlbumId: 400 });

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.downloadJobs.ids).toContain(stale.id);
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({
        status: "failed", error: "Cleaned up as stale by user request",
    });
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: inBatch.id } })).toMatchObject({
        status: "failed", error: "Parent batch cleaned up as stale",
    });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("album 400"));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("album 401"));
});
