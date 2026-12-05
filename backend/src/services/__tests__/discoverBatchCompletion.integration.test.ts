/**
 * A Discover Weekly batch whose downloads have all finished moves to the scan
 * step in one transaction: every failed album is recorded as unavailable (an
 * album already recorded this week counts one more attempt), a job with no
 * album id is passed over, and the batch carries the final counts decided from
 * the jobs re-read inside the move. If any job is active again at the move (a
 * tray retry), or another writer ended the batch, the check writes, sends and
 * queues nothing. Real database.
 */

import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const USER = "discover_completion_user";
const WEEK = new Date("2026-10-05T00:00:00.000Z");
const ALBUMS = {
    gwam: { mbid: "d0484284-1ee7-4157-951a-50f003cbcfb4", title: "Guess Who’s a Mess" },
    idk: { mbid: "10e85e9b-0f07-33d4-a927-18a273f86eca", title: "I Don't Know What I'm Doing" },
};

let discoverWeeklyService: typeof import("../discoverWeekly").discoverWeeklyService;

beforeAll(async () => {
    ({ discoverWeeklyService } = await import("../discoverWeekly"));
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

const job = (batchId: string, status: string, album?: { mbid: string; title: string }) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, discoveryBatchId: batchId, type: "album", status,
            subject: `Brad Sucks - ${album?.title ?? "an album with no id"}`, targetMbid: album?.mbid ?? null,
            metadata: { artistName: "Brad Sucks", albumTitle: album?.title ?? "an album with no id", similarity: 0.8, tier: "medium" },
        },
    });

it("records each failed album once, skips a job with no album id, and moves the batch to the scan step", async () => {
    const batch = await prisma.discoveryBatch.create({
        data: { userId: USER, weekStart: WEEK, targetSongCount: 3, totalAlbums: 3, status: "downloading" },
    });
    await prisma.unavailableAlbum.create({
        data: {
            userId: USER, weekStartDate: WEEK, albumMbid: ALBUMS.idk.mbid, artistName: "Brad Sucks",
            albumTitle: ALBUMS.idk.title, similarity: 0.8, tier: "medium", attemptNumber: 1,
        },
    });
    await job(batch.id, "completed", ALBUMS.gwam);
    await job(batch.id, "failed", ALBUMS.idk);
    await job(batch.id, "failed");

    await discoverWeeklyService.checkBatchCompletion(batch.id);

    expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
        status: "scanning", completedAlbums: 1, failedAlbums: 2,
    });
    const unavailable = await prisma.unavailableAlbum.findMany({ where: { userId: USER, weekStartDate: WEEK } });
    expect(unavailable.map((u) => [u.albumMbid, u.attemptNumber])).toEqual([[ALBUMS.idk.mbid, 2]]);
});

describe("a job the user cancelled", () => {
    const cancelled = async (batchId: string, album: { mbid: string; title: string }) => {
        const j = await job(batchId, "failed", album);
        return prisma.downloadJob.update({
            where: { id: j.id },
            data: { error: "Cancelled by user", metadata: { ...(j.metadata as object), cancelled: true } },
        });
    };
    const batchOf = (week: string, total: number) =>
        prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: new Date(week), targetSongCount: total, totalAlbums: total, status: "downloading" },
        });
    const unavailable = (week: string) =>
        prisma.unavailableAlbum.findMany({ where: { userId: USER, weekStartDate: new Date(week) } });

    it("is never recorded as an unavailable album, and is not counted as a failure", async () => {
        const week = "2026-10-12T00:00:00.000Z";
        const batch = await batchOf(week, 2);
        await job(batch.id, "completed", ALBUMS.gwam);
        await cancelled(batch.id, ALBUMS.idk);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "scanning", completedAlbums: 1, failedAlbums: 0,
        });
        expect(await unavailable(week)).toEqual([]);
    });

    it("leaves a batch with one real failure and one cancel as 'all downloads failed', recording only the failure", async () => {
        const week = "2026-10-19T00:00:00.000Z";
        const batch = await batchOf(week, 2);
        await job(batch.id, "failed", ALBUMS.gwam);
        await cancelled(batch.id, ALBUMS.idk);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "failed", completedAlbums: 0, failedAlbums: 1, errorMessage: "All downloads failed",
        });
        expect((await unavailable(week)).map((u) => u.albumMbid)).toEqual([ALBUMS.gwam.mbid]);
    });

    it("ends a batch of only cancelled jobs as cancelled, not as 'all downloads failed'", async () => {
        const week = "2026-10-26T00:00:00.000Z";
        const batch = await batchOf(week, 1);
        await cancelled(batch.id, ALBUMS.gwam);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        const row = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } });
        expect(row).toMatchObject({ status: "failed", failedAlbums: 0 });
        expect(row.errorMessage).toBe("All downloads cancelled");
        expect(await unavailable(week)).toEqual([]);
    });
});

describe("a batch another writer ends just before the check's move", () => {
    const OTHER_ENDING = "Stale cleanup: batch ended by another writer";

    // checkBatchCompletion's move is its only transaction, and it re-reads the batch inside it. Before the move
    // begins, another writer ends the batch: the re-read sees the ending and the check stands down.
    const endBatchBeforeMove = (batchId: string) => {
        const real = prisma.$transaction.bind(prisma);
        const caught = { moves: 0 };
        jest.spyOn(prisma, "$transaction").mockImplementation((async (arg: any, options?: any) => {
            if (caught.moves === 0) {
                caught.moves = 1;
                await prisma.discoveryBatch.update({
                    where: { id: batchId },
                    data: { status: "failed", errorMessage: OTHER_ENDING, completedAt: new Date() },
                });
            }
            return (real as any)(arg, options);
        }) as any);
        return caught;
    };

    let scanSpy: jest.SpyInstance;
    let emitSpy: jest.SpyInstance;
    beforeEach(async () => {
        const scanRequest = await import("../../workers/scanRequest");
        const { eventBus } = await import("../eventBus");
        scanSpy = jest.spyOn(scanRequest, "requestScan");
        emitSpy = jest.spyOn(eventBus, "emit");
    });
    afterEach(() => jest.restoreAllMocks());

    const sentEndings = () => ({
        complete: emitSpy.mock.calls.filter(([e]) => e.type === "discover:complete"),
        scanning: emitSpy.mock.calls.filter(([e]) => e.type === "discover:progress" && e.payload.status === "scanning"),
    });

    it("when every job failed, leaves the other writer's ending and records no unavailable album", async () => {
        const week = new Date("2026-11-02T00:00:00.000Z");
        const batch = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: week, targetSongCount: 2, totalAlbums: 2, status: "downloading" },
        });
        await prisma.unavailableAlbum.create({
            data: {
                userId: USER, weekStartDate: week, albumMbid: ALBUMS.idk.mbid, artistName: "Brad Sucks",
                albumTitle: ALBUMS.idk.title, similarity: 0.8, tier: "medium", attemptNumber: 1,
            },
        });
        await job(batch.id, "failed", ALBUMS.gwam);
        await job(batch.id, "failed", ALBUMS.idk);
        const caught = endBatchBeforeMove(batch.id);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(caught.moves).toBe(1);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "failed", errorMessage: OTHER_ENDING,
        });
        const unavailable = await prisma.unavailableAlbum.findMany({ where: { userId: USER, weekStartDate: week } });
        expect(unavailable.map((u) => [u.albumMbid, u.attemptNumber])).toEqual([[ALBUMS.idk.mbid, 1]]);
        expect(sentEndings()).toEqual({ complete: [], scanning: [] });
        expect(scanSpy).not.toHaveBeenCalled();
    });

    it("when some jobs completed, requests no scan and leaves the batch failed", async () => {
        const week = new Date("2026-11-09T00:00:00.000Z");
        const batch = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: week, targetSongCount: 2, totalAlbums: 2, status: "downloading" },
        });
        await job(batch.id, "completed", ALBUMS.gwam);
        await job(batch.id, "failed", ALBUMS.idk);
        const caught = endBatchBeforeMove(batch.id);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(caught.moves).toBe(1);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "failed", errorMessage: OTHER_ENDING,
        });
        expect(await prisma.unavailableAlbum.findMany({ where: { userId: USER, weekStartDate: week } })).toEqual([]);
        expect(sentEndings()).toEqual({ complete: [], scanning: [] });
        expect(scanSpy).not.toHaveBeenCalled();
    });
});

describe("a job retried in the tray while the check runs", () => {
    // The tray's retry reopens its job as pending and copies the batch id, never touching the batch row. It lands
    // after checkBatchCompletion's first read; at the move (its only transaction) it has just committed.
    const retryBeforeMove = (failedId: string) => {
        const real = prisma.$transaction.bind(prisma);
        const caught = { moves: 0 };
        jest.spyOn(prisma, "$transaction").mockImplementation((async (arg: any, options?: any) => {
            if (caught.moves === 0) {
                caught.moves = 1;
                const jobs = await import("../downloads/jobs");
                const failed = await jobs.findRetryable(USER, failedId);
                const plan = jobs.planRetry(failed!);
                if (!("kind" in plan) || plan.kind !== "album") throw new Error(`retry plan refused: ${JSON.stringify(plan)}`);
                await jobs.retryAlbum(failed!, plan);
            }
            return (real as any)(arg, options);
        }) as any);
        return caught;
    };

    let scanSpy: jest.SpyInstance;
    let emitSpy: jest.SpyInstance;
    beforeEach(async () => {
        const scanRequest = await import("../../workers/scanRequest");
        const { eventBus } = await import("../eventBus");
        scanSpy = jest.spyOn(scanRequest, "requestScan");
        emitSpy = jest.spyOn(eventBus, "emit");
    });
    afterEach(() => jest.restoreAllMocks());

    it("with one failed job, the week stays downloading, records nothing and ends nothing", async () => {
        const week = new Date("2026-11-16T00:00:00.000Z");
        const batch = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: week, targetSongCount: 1, totalAlbums: 1, status: "downloading" },
        });
        const failed = await job(batch.id, "failed", ALBUMS.gwam);
        const caught = retryBeforeMove(failed.id);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(caught.moves).toBe(1);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "downloading",
        });
        expect(await prisma.unavailableAlbum.findMany({ where: { userId: USER, weekStartDate: week } })).toEqual([]);
        expect(emitSpy.mock.calls.filter(([e]) => e.type === "discover:complete")).toEqual([]);
        expect(scanSpy).not.toHaveBeenCalled();
    });

    it("with one completed job, no scan is requested and the week stays downloading", async () => {
        const week = new Date("2026-11-23T00:00:00.000Z");
        const batch = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: week, targetSongCount: 2, totalAlbums: 2, status: "downloading" },
        });
        await job(batch.id, "completed", ALBUMS.gwam);
        const failed = await job(batch.id, "failed", ALBUMS.idk);
        const caught = retryBeforeMove(failed.id);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(caught.moves).toBe(1);
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "downloading",
        });
        expect(await prisma.unavailableAlbum.findMany({ where: { userId: USER, weekStartDate: week } })).toEqual([]);
        expect(emitSpy.mock.calls.filter(([e]) => e.payload?.status === "scanning")).toEqual([]);
        expect(scanSpy).not.toHaveBeenCalled();
    });

    it("when the retried job completes, its cleared predecessor counts in neither the counts nor the unavailable albums", async () => {
        const week = new Date("2026-11-30T00:00:00.000Z");
        const batch = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: week, targetSongCount: 1, totalAlbums: 1, status: "downloading" },
        });
        const jobs = await import("../downloads/jobs");
        const failed = (await jobs.findRetryable(USER, (await job(batch.id, "failed", ALBUMS.gwam)).id))!;
        const plan = jobs.planRetry(failed);
        if (!("kind" in plan) || plan.kind !== "album") throw new Error(`retry plan refused: ${JSON.stringify(plan)}`);
        const outcome = await jobs.retryAlbum(failed, plan);
        if (!("replacement" in outcome)) throw new Error("retry made no replacement");
        await prisma.downloadJob.update({ where: { id: outcome.replacement.id }, data: { status: "completed" } });

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "scanning", completedAlbums: 1, failedAlbums: 0,
        });
        expect(await prisma.unavailableAlbum.findMany({ where: { userId: USER, weekStartDate: week } })).toEqual([]);
    });
});

describe("a tray retry racing the check's transaction", () => {
    // The lock protocol: the check locks the batch row before its re-read (discoverWeekly), and a retry locks the
    // same row before claiming its job (jobs.retryOnce). The two orders are then the only outcomes, each ending a
    // consistent world. Trials run both calls at once and check no order deadlocks or ends a week mid-decision.
    it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])("trial %i: both orders end consistent, neither errors", async (i) => {
        const week = new Date(Date.UTC(2027, 0, i));
        const batch = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: week, targetSongCount: 1, totalAlbums: 1, status: "downloading" },
        });
        const failed = await job(batch.id, "failed", ALBUMS.gwam);
        const jobs = await import("../downloads/jobs");
        const retry = (async () => {
            const found = await jobs.findRetryable(USER, failed.id);
            const plan = jobs.planRetry(found!);
            if ("refused" in plan) return plan;
            if (plan.kind !== "album") throw new Error(`not an album plan: ${JSON.stringify(plan)}`);
            return jobs.retryAlbum(found!, plan);
        })();

        const [, outcome] = await Promise.all([discoverWeeklyService.checkBatchCompletion(batch.id), retry]);

        const row = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } });
        expect(["downloading", "scanning", "failed"]).toContain(row.status);
        const live = await prisma.downloadJob.findMany({ where: { discoveryBatchId: batch.id, cleared: false } });
        const running = live.some((j) => j.status === "pending" || j.status === "processing");
        // Retried first, the week waits for the replacement; ended first, the retry is refused and makes nothing.
        expect(running).toBe(row.status === "downloading");
        if (row.status !== "downloading") expect(outcome).toEqual({ refused: jobs.WEEK_ENDED });
    });
});
