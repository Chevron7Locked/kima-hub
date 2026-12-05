/**
 * Discover Weekly settles its download jobs through the download-job module: an album that cannot be acquired, or
 * whose acquisition throws, fails its job with the failure marks; a job another path settled first is not moved back;
 * and a batch that timed out fails its waiting jobs and tells the batch, which then moves on. A batch that completes
 * carries no error message, not even the scan re-ask mark. Real database; the recommendations and the acquisition
 * itself are stubbed, as is the failed-week ending's Lidarr artist pass.
 */
import { randomUUID } from "crypto";
import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { discoveryAlbumLifecycle, discoverySeeding } from "../discovery";
import { acquisitionService } from "../acquisitionService";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import { UNEXPECTED_FAILURE } from "../downloads/failureReason";
import * as batchUpdate from "../discovery/optimisticBatchUpdate";
import * as discoverArtistCleanup from "../discovery/discoverArtistCleanup";
import * as scanRequest from "../../workers/scanRequest";
import { discoverBuildFixtures } from "../../__tests__/helpers/discoverBuildFixtures";
import { logger } from "../../utils/logger";

jest.setTimeout(60_000);

const USER = "discover_jobs_user";
const MINUTES = 60 * 1000;

let discoverWeeklyService: typeof import("../discoverWeekly").discoverWeeklyService;

beforeAll(async () => {
    connectJobOwners();
    ({ discoverWeeklyService } = await import("../discoverWeekly"));
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
    await prisma.userDiscoverConfig.create({ data: { userId: USER, enabled: true, playlistSize: 4 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

afterEach(() => jest.restoreAllMocks());

// The timeouts and settles under test end weeks, and the failed-week ending asks Lidarr to remove artists. Only that
// pass is stood in for: no test reads a Lidarr that is not there or leaves an admin notice in the suite database.
// A generation's acquisitions are stood in for where it runs, so a download source counts as set up.
beforeEach(() => {
    jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists").mockResolvedValue({ removed: 0, kept: 0, failed: [] });
    jest.spyOn(acquisitionService, "hasDownloadSource").mockResolvedValue(true);
});

const album = (title: string) => ({
    artistName: "Brad Sucks", albumTitle: title, albumMbid: randomUUID(), similarity: 0.8, tier: "medium" as const,
});

describe("generating the playlist", () => {
    it("fails an album that cannot be acquired and one whose acquisition throws, and leaves a settled job and a started one as they are", async () => {
        const [nothing, throws, settledFirst, started] = [album("Nothing"), album("Throws"), album("Settled first"), album("Started")];
        jest.spyOn(discoveryAlbumLifecycle, "processBeforeGeneration").mockResolvedValue(undefined as never);
        jest.spyOn(discoverySeeding, "getSeedArtists").mockResolvedValue([{ name: "Brad Sucks", mbid: null }] as never);
        jest.spyOn(discoverWeeklyService as never, "prefetchSimilarArtists").mockResolvedValue(new Map() as never);
        jest.spyOn(discoverWeeklyService as never, "findRecommendedAlbumsMultiStrategy").mockResolvedValue(
            [nothing, throws, settledFirst, started] as never
        );
        jest.spyOn(acquisitionService, "acquireAlbum").mockImplementation((async (request: { mbid: string }, context: { existingJobId: string }) => {
            const job = { id: context.existingJobId };
            if (request.mbid === nothing.albumMbid) return { success: false, error: "nothing found" };
            if (request.mbid === throws.albumMbid) throw new Error("boom");
            if (request.mbid === settledFirst.albumMbid) {
                // A webhook settled the job before acquisition came back.
                await downloadJobs.fail([job], "Lidarr said no");
                return { success: true, source: "lidarr", correlationId: "corr-1" };
            }
            await downloadJobs.start(job.id, { correlationId: "corr-2", lidarrAlbumId: 7 });
            return { success: true, source: "lidarr", correlationId: "corr-2" };
        }) as never);

        const batchId = (await discoverWeeklyService.generatePlaylist({ userId: USER })).batchId!;

        const jobs = await prisma.downloadJob.findMany({ where: { discoveryBatchId: batchId } });
        const byMbid = (mbid: string) => jobs.find((j) => j.targetMbid === mbid)!;
        expect(byMbid(nothing.albumMbid)).toMatchObject({ status: "failed", error: "nothing found" });
        expect(byMbid(nothing.albumMbid).metadata).toMatchObject({ statusText: "nothing found" });
        expect(byMbid(nothing.albumMbid).metadata).toHaveProperty("failedAt");
        expect(byMbid(throws.albumMbid)).toMatchObject({ status: "failed", error: UNEXPECTED_FAILURE });
        expect(byMbid(throws.albumMbid).metadata).toHaveProperty("failedAt");
        expect(byMbid(settledFirst.albumMbid)).toMatchObject({ status: "failed", error: "Lidarr said no" });
        // The correlation id is not a download id: the job still waits for Lidarr's grab, which matches it.
        expect(byMbid(started.albumMbid)).toMatchObject({ status: "processing", lidarrRef: null, correlationId: "corr-2" });
        const { simpleDownloadManager } = await import("../simpleDownloadManager");
        expect(await simpleDownloadManager.onDownloadGrabbed("dl-real-1", started.albumMbid, "Started", "Brad Sucks", 7)).toEqual({
            matched: true, jobId: byMbid(started.albumMbid).id,
        });
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: byMbid(started.albumMbid).id } })).toMatchObject({
            status: "processing", lidarrRef: "dl-real-1",
        });
        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("downloading");
    });

    it("does not skip an album because another user's job for it is in the queue", async () => {
        const wanted = album("Someone else has it");
        const OTHER = "discover_jobs_other";
        await prisma.user.deleteMany({ where: { id: OTHER } });
        await prisma.user.create({ data: { id: OTHER, username: OTHER, passwordHash: "x", role: "user", tokenVersion: 0 } });
        await prisma.downloadJob.create({
            data: {
                userId: OTHER, type: "album", status: "pending", subject: "Brad Sucks - Someone else has it",
                targetMbid: wanted.albumMbid, metadata: { artistName: "Brad Sucks", albumTitle: wanted.albumTitle },
            },
        });
        jest.spyOn(discoveryAlbumLifecycle, "processBeforeGeneration").mockResolvedValue(undefined as never);
        jest.spyOn(discoverySeeding, "getSeedArtists").mockResolvedValue([{ name: "Brad Sucks", mbid: null }] as never);
        jest.spyOn(discoverWeeklyService as never, "prefetchSimilarArtists").mockResolvedValue(new Map() as never);
        jest.spyOn(discoverWeeklyService as never, "findRecommendedAlbumsMultiStrategy").mockResolvedValue([wanted] as never);
        jest.spyOn(acquisitionService, "acquireAlbum").mockResolvedValue({ success: false, error: "nothing found" } as never);

        try {
            const { batchId } = await discoverWeeklyService.generatePlaylist({ userId: USER });
            const mine = await prisma.downloadJob.findMany({ where: { discoveryBatchId: batchId, targetMbid: wanted.albumMbid } });
            expect(mine).toHaveLength(1);
            expect(mine[0].userId).toBe(USER);
        } finally {
            await prisma.user.deleteMany({ where: { id: OTHER } });
        }
    });
});

describe("a batch that ran too long", () => {
    const batchWith = async (ageMs: number, weekStart: string) =>
        prisma.discoveryBatch.create({
            data: {
                userId: USER, weekStart: new Date(weekStart), targetSongCount: 2, totalAlbums: 2, status: "downloading",
                createdAt: new Date(Date.now() - ageMs),
            },
        });
    const job = (batchId: string, status: string, madeMsAgo?: number) =>
        prisma.downloadJob.create({
            data: {
                userId: USER, discoveryBatchId: batchId, type: "album", status, subject: "Brad Sucks - A Record",
                createdAt: madeMsAgo === undefined ? undefined : new Date(Date.now() - madeMsAgo),
                metadata: { artistName: "Brad Sucks", albumTitle: "A Record", downloadType: "discovery" },
            },
        });

    it("fails the jobs still waiting, with the failure marks, and the batch moves on with what finished", async () => {
        const batch = await batchWith(45 * MINUTES, "2026-09-07T00:00:00.000Z");
        await job(batch.id, "completed");
        const waiting = await job(batch.id, "processing", 45 * MINUTES);

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } });
        expect(row).toMatchObject({ status: "failed", error: "Batch timeout - download took too long" });
        expect(row.metadata).toHaveProperty("failedAt");
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "scanning", completedAlbums: 1, failedAlbums: 1,
        });
    });

    it("moves on a batch whose jobs have all settled when its check after the last one failed", async () => {
        const batch = await batchWith(5 * MINUTES, "2026-09-21T00:00:00.000Z");
        await job(batch.id, "completed");
        await job(batch.id, "failed");

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "scanning", completedAlbums: 1, failedAlbums: 1,
        });
    });

    it("force-fails a batch past two hours with its jobs, with the failure marks", async () => {
        const batch = await batchWith(3 * 60 * MINUTES, "2026-09-14T00:00:00.000Z");
        const waiting = await job(batch.id, "pending");

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } });
        expect(row).toMatchObject({ status: "failed", error: "Batch force-failed due to timeout" });
        expect(row.metadata).toHaveProperty("failedAt");
        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("failed");
    });

    it("runs on a week past the with-completions timeout whose running download joined a minute ago", async () => {
        const batch = await batchWith(45 * MINUTES, "2026-10-05T00:00:00.000Z");
        await job(batch.id, "completed");
        const retried = await job(batch.id, "pending", MINUTES);

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: retried.id } })).status).toBe("pending");
        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("downloading");
    });

    it("runs on a week past the no-completions timeout whose processing download started minutes ago", async () => {
        const batch = await batchWith(75 * MINUTES, "2026-10-12T00:00:00.000Z");
        const running = await prisma.downloadJob.create({
            data: {
                userId: USER, discoveryBatchId: batch.id, type: "album", status: "processing",
                subject: "Brad Sucks - A Record", startedAt: new Date(Date.now() - 5 * MINUTES),
                metadata: { artistName: "Brad Sucks", albumTitle: "A Record", downloadType: "discovery" },
            },
        });

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: running.id } })).status).toBe("processing");
        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("downloading");
    });

    it("still force-fails at two hours a week whose download joined a minute ago", async () => {
        const batch = await batchWith(3 * 60 * MINUTES, "2026-10-19T00:00:00.000Z");
        const retried = await job(batch.id, "pending", MINUTES);

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: retried.id } })).status).toBe("failed");
        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("failed");
    });
});

describe("a stuck batch that throws", () => {
    const batchWith = async (ageMs: number, weekStart: string, status = "downloading") =>
        prisma.discoveryBatch.create({
            data: {
                userId: USER, weekStart: new Date(weekStart), targetSongCount: 2, totalAlbums: 2, status,
                createdAt: new Date(Date.now() - ageMs),
            },
        });
    const job = (batchId: string, status: string, madeMsAgo?: number) =>
        prisma.downloadJob.create({
            data: {
                userId: USER, discoveryBatchId: batchId, type: "album", status, subject: "Brad Sucks - A Record",
                createdAt: madeMsAgo === undefined ? undefined : new Date(Date.now() - madeMsAgo),
                metadata: { artistName: "Brad Sucks", albumTitle: "A Record", downloadType: "discovery" },
            },
        });

    beforeEach(async () => {
        await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
        // Only this user's batches: other test files may leave stuck batches of their own in the suite DB.
        const findMany = prisma.discoveryBatch.findMany.bind(prisma.discoveryBatch);
        jest.spyOn(prisma.discoveryBatch, "findMany").mockImplementation(((args: { where?: object }) =>
            findMany({ ...args, where: { ...args?.where, userId: USER } })) as never);
    });

    it("does not stop the check for the batches after it", async () => {
        const throws = await batchWith(3 * 60 * MINUTES, "2026-10-05T00:00:00.000Z");
        const other = await batchWith(3 * 60 * MINUTES, "2026-10-12T00:00:00.000Z");
        // The fault sits on the timeout's write, so that week is left running for the next sweep.
        const write = prisma.discoveryBatch.updateMany.bind(prisma.discoveryBatch);
        jest.spyOn(prisma.discoveryBatch, "updateMany").mockImplementation(((args: any) =>
            args?.where?.id === throws.id
                ? Promise.reject(new Error("connection lost"))
                : write(args)) as never);
        const errors = jest.spyOn(logger, "error").mockImplementation(() => {});

        const forced = await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        expect(forced).toBe(1);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
            status: "failed", errorMessage: "Batch timed out after 2 hours",
        });
        expect(errors.mock.calls.some(([message]) => String(message).includes(throws.id))).toBe(true);
    });

    it("leaves a batch past two hours running when failing its downloads throws, and fails both on the next check", async () => {
        const batch = await batchWith(3 * 60 * MINUTES, "2026-11-02T00:00:00.000Z");
        await job(batch.id, "completed");
        const waiting = await job(batch.id, "processing");
        // The batch's own check, told by the fail, would move a batch with a finished album to scanning.
        jest.spyOn(scanRequest, "requestScan").mockResolvedValue({ queued: false, reason: "stub" } as never);
        jest.spyOn(downloadJobs, "failAndStop").mockRejectedValueOnce(new Error("connection lost"));
        jest.spyOn(logger, "error").mockImplementation(() => {});

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);
        await downloadJobs.whenIdle();
        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("downloading");
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe("processing");

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
        await downloadJobs.whenIdle();
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({
            status: "failed", error: "Batch force-failed due to timeout",
        });
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "failed", errorMessage: "Batch timed out after 2 hours",
        });
    });

    it("ends a batch past two hours with the timeout when its own check moved it on first", async () => {
        const batch = await batchWith(3 * 60 * MINUTES, "2026-11-09T00:00:00.000Z");
        await job(batch.id, "completed");
        const waiting = await job(batch.id, "processing");
        const scan = jest.spyOn(scanRequest, "requestScan").mockResolvedValue({ queued: false, reason: "stub" } as never);
        const write = prisma.discoveryBatch.updateMany.bind(prisma.discoveryBatch);
        // The timeout's write waits for the check the job fail started, so that check writes first.
        jest.spyOn(prisma.discoveryBatch, "updateMany").mockImplementation((async (args: any) => {
            if (args?.data?.errorMessage === "Batch timed out after 2 hours") await downloadJobs.whenIdle();
            return write(args);
        }) as never);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
        await downloadJobs.whenIdle();

        expect(scan).toHaveBeenCalledWith(expect.objectContaining({ discoveryBatchId: batch.id }));
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({
            status: "failed", error: "Batch force-failed due to timeout",
        });
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "failed", errorMessage: "Batch timed out after 2 hours",
        });
    });

    it("still fails a timed-out batch's downloads when a scanning batch's scan request throws", async () => {
        const scanning = await batchWith(15 * MINUTES, "2026-10-19T00:00:00.000Z", "scanning");
        const timedOut = await batchWith(90 * MINUTES, "2026-10-26T00:00:00.000Z");
        const waiting = await job(timedOut.id, "processing", 90 * MINUTES);
        jest.spyOn(scanRequest, "requestScan").mockImplementation((async (req: { discoveryBatchId?: string }) => {
            if (req.discoveryBatchId === scanning.id) throw new Error("connection lost");
            return { queued: false, reason: "stub" };
        }) as never);
        jest.spyOn(logger, "error").mockImplementation(() => {});

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({
            status: "failed", error: "Batch timeout - download took too long",
        });
    });
});

describe("a batch's scan", () => {
    const scanningBatch = (weekStart: string, ageMs: number, scanAgeMs: number | null) =>
        prisma.discoveryBatch.create({
            data: {
                userId: USER, weekStart: new Date(weekStart), targetSongCount: 2, totalAlbums: 1, status: "scanning",
                completedAlbums: 1, createdAt: new Date(Date.now() - ageMs),
                scanStartedAt: scanAgeMs === null ? null : new Date(Date.now() - scanAgeMs),
            },
        });
    const row = (id: string) => prisma.discoveryBatch.findUniqueOrThrow({ where: { id } });
    let scan: jest.SpyInstance;
    let readBatches: jest.SpyInstance;
    let ownBatches: (args: { where?: object }) => Promise<unknown>;

    beforeEach(async () => {
        await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
        // Only this user's batches: other test files may leave stuck batches of their own in the suite DB.
        const findMany = prisma.discoveryBatch.findMany.bind(prisma.discoveryBatch);
        ownBatches = (args) => findMany({ ...args, where: { ...args?.where, userId: USER } } as never);
        readBatches = jest.spyOn(prisma.discoveryBatch, "findMany").mockImplementation(ownBatches as never);
        scan = jest.spyOn(scanRequest, "requestScan").mockResolvedValue({ queued: false, reason: "stub" } as never);
    });

    it("is not failed or re-asked when it started scanning a moment ago, however old the batch", async () => {
        const batch = await scanningBatch("2026-11-16T00:00:00.000Z", 40 * MINUTES, 2 * MINUTES);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);

        expect(scan).not.toHaveBeenCalled();
        expect(await row(batch.id)).toMatchObject({ status: "scanning", errorMessage: null });
    });

    it("is re-asked once 12 minutes into its scan, keeping when the scan started", async () => {
        const batch = await scanningBatch("2026-11-16T00:00:00.000Z", 50 * MINUTES, 12 * MINUTES);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);

        expect(scan).toHaveBeenCalledTimes(1);
        expect(await row(batch.id)).toMatchObject({
            status: "scanning", errorMessage: "scan-retry-queued", scanStartedAt: batch.scanStartedAt,
        });
    });

    it("is failed 31 minutes into its scan", async () => {
        const batch = await scanningBatch("2026-11-16T00:00:00.000Z", 60 * MINUTES, 31 * MINUTES);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);

        expect(await row(batch.id)).toMatchObject({ status: "failed", errorMessage: "Scan timed out after 30 minutes" });
    });

    it("is timed from when the batch was made when it has no scan start", async () => {
        const retried = await scanningBatch("2026-11-16T00:00:00.000Z", 12 * MINUTES, null);
        const failed = await scanningBatch("2026-11-23T00:00:00.000Z", 31 * MINUTES, null);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(2);

        expect(scan).toHaveBeenCalledWith(expect.objectContaining({ discoveryBatchId: retried.id }));
        expect(await row(retried.id)).toMatchObject({ status: "scanning", errorMessage: "scan-retry-queued" });
        expect(await row(failed.id)).toMatchObject({ status: "failed", errorMessage: "Scan timed out after 30 minutes" });
    });

    it("stamps when the scan started on the move to scanning, and a later check leaves it", async () => {
        const batch = await prisma.discoveryBatch.create({
            data: {
                userId: USER, weekStart: new Date("2026-11-30T00:00:00.000Z"), targetSongCount: 2, totalAlbums: 1,
                status: "downloading", createdAt: new Date(Date.now() - 40 * MINUTES),
            },
        });
        await prisma.downloadJob.create({
            data: {
                userId: USER, discoveryBatchId: batch.id, type: "album", status: "completed", subject: "Brad Sucks - A Record",
                metadata: { artistName: "Brad Sucks", albumTitle: "A Record", downloadType: "discovery" },
            },
        });
        const before = Date.now();

        await discoverWeeklyService.checkBatchCompletion(batch.id);
        const moved = await row(batch.id);
        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(moved.status).toBe("scanning");
        expect(moved.scanStartedAt!.getTime()).toBeGreaterThanOrEqual(before);
        expect((await row(batch.id)).scanStartedAt).toEqual(moved.scanStartedAt);
    });

    it("is not re-asked when its mark fails to save, and is asked once on the next check", async () => {
        const batch = await scanningBatch("2026-12-07T00:00:00.000Z", 50 * MINUTES, 12 * MINUTES);
        jest.spyOn(batchUpdate, "updateBatchStatus").mockResolvedValueOnce({ success: false, retries: 0, error: "connection lost" });

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);
        expect(scan).not.toHaveBeenCalled();

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);
        expect(scan).toHaveBeenCalledTimes(1);
        expect(await row(batch.id)).toMatchObject({ status: "scanning", errorMessage: "scan-retry-queued" });
    });

    it("is left unmarked when its scan request throws, so the next check asks again", async () => {
        const batch = await scanningBatch("2026-12-14T00:00:00.000Z", 50 * MINUTES, 12 * MINUTES);
        scan.mockRejectedValueOnce(new Error("redis down"));
        jest.spyOn(logger, "error").mockImplementation(() => {});

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);
        expect(await row(batch.id)).toMatchObject({ status: "scanning", errorMessage: null });

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
        expect(scan).toHaveBeenCalledTimes(2);
        expect(await row(batch.id)).toMatchObject({ errorMessage: "scan-retry-queued" });
    });

    it("keeps the ending of a batch another writer failed after it was read, and does not ask its scan", async () => {
        const batch = await scanningBatch("2026-12-21T00:00:00.000Z", 50 * MINUTES, 12 * MINUTES);
        readBatches.mockImplementationOnce((async (args: { where?: object }) => {
            const read = await ownBatches(args);
            await prisma.discoveryBatch.update({
                where: { id: batch.id },
                data: { status: "failed", errorMessage: "Cancelled by user", completedAt: new Date() },
            });
            return read;
        }) as never);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);

        expect(scan).not.toHaveBeenCalled();
        expect(await row(batch.id)).toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
    });
});

describe("a batch that completes", () => {
    const P = "zz-scanRetryMark-";
    const BATCH = `${P}batch`;
    const RG = "rg-scan-retry-mark";
    const fx = discoverBuildFixtures(P);

    beforeAll(fx.wipe);
    afterAll(fx.wipe);
    beforeEach(fx.wipe);

    it("holds no error message when the playlist is built after a scan re-ask", async () => {
        await fx.seedScanningBatch(BATCH, [
            { artistName: "Brad Sucks", albumTitle: "Reasked", albumMbid: RG, lidarrAlbumId: 4321 },
        ]);
        await fx.seedDiscoverSong(BATCH, { artistName: "Brad Sucks", albumTitle: "Reasked", rgMbid: RG });
        // The mark checkStuckBatch leaves when it re-asks a scan, standing when the re-asked scan comes back.
        await prisma.discoveryBatch.update({ where: { id: BATCH }, data: { errorMessage: "scan-retry-queued" } });
        jest.spyOn(discoverWeeklyService as never, "cleanupFailedArtists").mockResolvedValue(undefined as never);
        jest.spyOn(discoverWeeklyService as never, "cleanupOrphanedLidarrQueue").mockResolvedValue(undefined as never);

        await discoverWeeklyService.buildFinalPlaylist(BATCH);

        expect(await fx.batch(BATCH)).toMatchObject({ status: "completed", errorMessage: null });
    });
});
