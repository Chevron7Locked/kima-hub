/**
 * A Discover week's stuck timeouts (the 2 h limit and the 30/60-min downloading limit) fail its running downloads and
 * let go of them at Lidarr: the download leaves Lidarr's queue and the album is unmonitored, and a Soulseek transfer
 * is stopped. The jobs still read failed with the timeout's reason and are told as a failure, not a cancel. One Lidarr
 * holds stays marked owing the stop for the stuck-work check. Real database; Lidarr answers as it did in a recorded
 * run, refusing when asked.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { discoverWeeklyService } from "../discoverWeekly";
import { simpleDownloadManager } from "../simpleDownloadManager";
import * as discoverArtistCleanup from "../discovery/discoverArtistCleanup";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import { queueCleaner } from "../../jobs/queueCleaner";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const { unmonitored, removedFromQueue, replay } = useLidarrCancelScenario();

const USER = "zz-discover-timeout-lidarr-user";
const MINUTES = 60 * 1000;
const HOURS = 60 * MINUTES;
// The download and album the recorded Lidarr run queued.
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;
const QUEUE_DELETE = "/api/v1/queue/1154813163?removeFromClient=true&blocklist=false&skipRedownload=true";
const FORCE_FAILED = "Batch force-failed due to timeout";
const TOOK_TOO_LONG = "Batch timeout - download took too long";
let weekNumber = 0;

/** A downloading week made `ageMs` ago. */
const week = (ageMs: number) =>
    prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date(Date.UTC(2026, 9, weekNumber++)), targetSongCount: 1, totalAlbums: 1,
            status: "downloading", createdAt: new Date(Date.now() - ageMs),
        },
    });

/** The week's download of the recorded album, processing for `ageMs`. */
const download = (batchId: string, ageMs: number, metadata: Prisma.InputJsonObject = {}) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, discoveryBatchId: batchId, type: "album", status: "processing",
            subject: "Brad Sucks - Guess Who's a Mess", lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM,
            createdAt: new Date(Date.now() - ageMs), startedAt: new Date(Date.now() - ageMs), metadata,
        },
    });

const jobRow = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });
const weekRow = (id: string) => prisma.discoveryBatch.findUniqueOrThrow({ where: { id } });

/** A job the timeout failed and Lidarr let go of: its failure as a timeout writes it, told, owing nothing. */
const expectFailedAndLetGo = async (id: string, reason: string) => {
    const row = await jobRow(id);
    expect(row).toMatchObject({
        status: "failed", error: reason, metadata: { statusText: reason, notificationSent: true },
    });
    expect(row.metadata).not.toHaveProperty("stopOwed");
    expect(row.metadata).not.toHaveProperty("cancelled");
};

beforeAll(async () => {
    connectJobOwners();
    // `checkBatchCompletion` waits 60 s for Lidarr's import before it reads the batch again; this file tests Lidarr.
    downloadJobs.onOwnerSettled("discoverBatch", async () => undefined);
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists").mockResolvedValue({ removed: 0, kept: 0, failed: [] });
    // The sweeps read every user's running weeks and owed stops; only this file's are read.
    const weeks = prisma.discoveryBatch.findMany.bind(prisma.discoveryBatch);
    jest.spyOn(prisma.discoveryBatch, "findMany")
        .mockImplementation(((args: any) => weeks({ ...args, where: { ...args?.where, userId: USER } })) as never);
    const owing = downloadJobs.findOwingStop;
    jest.spyOn(downloadJobs, "findOwingStop").mockImplementation(async () => {
        const ours = await prisma.downloadJob.findMany({ where: { userId: USER }, select: { id: true } });
        return (await owing()).filter((j) => ours.some((o) => o.id === j.id));
    });
});

afterEach(async () => {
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

it("lets Lidarr go of a download the 2 h timeout failed, which still reads failed and was told", async () => {
    const batch = await week(3 * HOURS);
    const job = await download(batch.id, 3 * HOURS);

    expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
    await downloadJobs.whenIdle();

    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
    await expectFailedAndLetGo(job.id, FORCE_FAILED);
    expect(await weekRow(batch.id)).toMatchObject({ status: "failed", errorMessage: "Batch timed out after 2 hours" });
});

it("lets Lidarr go of a download the downloading timeout failed, which still reads failed and was told", async () => {
    const batch = await week(90 * MINUTES);
    const job = await download(batch.id, 90 * MINUTES);

    expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
    await downloadJobs.whenIdle();

    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
    await expectFailedAndLetGo(job.id, TOOK_TOO_LONG);
});

it("leaves a download Lidarr holds failed and owing the stop, and the next stuck-work run lets it go", async () => {
    const batch = await week(90 * MINUTES);
    const job = await download(batch.id, 90 * MINUTES);
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    replay().refuse("DELETE", "/api/v1/queue/");

    await discoverWeeklyService.checkStuckBatches();
    await downloadJobs.whenIdle();

    expect(await jobRow(job.id)).toMatchObject({
        status: "failed", error: TOOK_TOO_LONG,
        metadata: { stopOwed: { reason: TOOK_TOO_LONG, remove: false }, notificationSent: true },
    });

    replay().allow();
    await queueCleaner.recoverStuckWork();
    await downloadJobs.whenIdle();

    // The refused ask, then the one Lidarr answered.
    expect(removedFromQueue()).toEqual([QUEUE_DELETE, QUEUE_DELETE]);
    await expectFailedAndLetGo(job.id, TOOK_TOO_LONG);
});

it.each([
    ["2 h", 3 * HOURS, FORCE_FAILED],
    ["downloading", 90 * MINUTES, TOOK_TOO_LONG],
])("stops the Soulseek transfer of a download the %s timeout failed", async (_name, age, reason) => {
    const batch = await week(age);
    const job = await prisma.downloadJob.create({
        data: {
            userId: USER, discoveryBatchId: batch.id, type: "album", status: "processing", subject: "Brad Sucks",
            createdAt: new Date(Date.now() - age), startedAt: new Date(Date.now() - age),
            metadata: { currentSource: "soulseek" },
        },
    });
    const stopped: string[] = [];
    const stopListening = downloadJobs.onStopped((jobs) => stopped.push(...jobs.map((j) => j.id)));

    try {
        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();
    } finally {
        stopListening();
    }

    expect(stopped).toEqual([job.id]);
    expect(await jobRow(job.id)).toMatchObject({ status: "failed", error: reason });
    expect(removedFromQueue()).toEqual([]);
});

it("keeps the remove a download already owed, not replacing it with the timeout's stop", async () => {
    const batch = await week(90 * MINUTES);
    const job = await download(batch.id, 90 * MINUTES, { stopOwed: { reason: "Removed", remove: true } });

    await discoverWeeklyService.checkStuckBatches();
    await downloadJobs.whenIdle();

    expect(await jobRow(job.id)).toMatchObject({
        status: "failed", error: TOOK_TOO_LONG, metadata: { stopOwed: { reason: "Removed", remove: true } },
    });
});

it("still ends the week on the 2 h timeout when the stop at Lidarr throws, the download owing it", async () => {
    const batch = await week(3 * HOURS);
    const job = await download(batch.id, 3 * HOURS);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    jest.spyOn(simpleDownloadManager, "stopAtLidarr").mockRejectedValueOnce(new Error("db down"));

    expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
    await downloadJobs.whenIdle();

    expect(await weekRow(batch.id)).toMatchObject({ status: "failed", errorMessage: "Batch timed out after 2 hours" });
    expect(await jobRow(job.id)).toMatchObject({
        status: "failed", error: FORCE_FAILED, metadata: { stopOwed: { reason: FORCE_FAILED, remove: false } },
    });
});
