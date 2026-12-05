/**
 * DELETE /discover/batch ends the cancelled batch through the one failed-week move: failed with completedAt and a
 * message, so the completed-only lookup behind /current skips it, its owner told once and its unused Discover artists
 * removed. Real database and router; the Bull queues are stood in for, since nothing here is queued.
 */

// Sign-in is passed through; the app below sets the user.
jest.mock("../../middleware/auth", () => ({
    ...jest.requireActual("../../middleware/auth"),
    requireAuthOrToken: (_req: any, _res: any, next: any) => next(),
    requireAdmin: (_req: any, _res: any, next: any) => next(),
    requireAcquirePermission: (_req: any, _res: any, next: any) => next(),
}));

jest.mock("../../workers/queues", () => require("./helpers/discoverMocks").discoverQueuesMock());

import express from "express";
import request from "supertest";
import { addWeeks, startOfWeek } from "date-fns";
import discoverRoutes from "../discover";
import { prisma } from "../../utils/db";
import { WEEK_STARTS_ON } from "../../lib/discoveryWeek";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import * as downloadJobs from "../../services/downloads/jobs";
import { connectJobOwners } from "../../services/downloads/owners";
import { eventBus } from "../../services/eventBus";
import * as discoverArtistCleanup from "../../services/discovery/discoverArtistCleanup";
import { mountAsServer } from "./helpers/serverMount";
import { discoverQueue } from "../../workers/queues";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { discoverWeeklyService } from "../../services/discoverWeekly";

const MARK = "zz-cancel";
let listener: string;

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
    req.user = { id: listener, username: `${MARK}-listener`, role: "user" };
    next();
});
mountAsServer(app, "/discover", discoverRoutes, "/api/discover");

const THIS_WEEK = startOfWeek(new Date(), { weekStartsOn: WEEK_STARTS_ON });
const LAST_WEEK = addWeeks(THIS_WEEK, -1);

async function cleanup() {
    await prisma.user.deleteMany({ where: { username: { startsWith: MARK } } });
}

beforeAll(async () => {
    connectJobOwners();
    await cleanup();
});
afterEach(async () => {
    // A cancel leaves its mark on the person's generation in Redis.
    await redisClient.del(`discover:generation-cancelled:${listener}`);
});
afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
    // The router pulls in services/listenBrainz, which opens the shared Redis
    // client at import. Left open, Jest finishes the suite and outlives the
    // process on that socket.
    await closeClient(redisClient);
});

beforeEach(async () => {
    await cleanup();
    listener = (await prisma.user.create({ data: { username: `${MARK}-listener`, passwordHash: "x" } })).id;
});

describe("DELETE /discover/batch -- cancel marks the batch failed, not completed", () => {
    it("writes a cancelled active batch as failed with completedAt and an error message", async () => {
        const before = Date.now();
        const stuck = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });

        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.batchesCancelled).toBe(1);
        expect(res.body.batchIds).toEqual([stuck.id]);

        // "completed" would make /current read the cancelled batch as a real, empty week.
        const batch = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } });
        expect(batch.status).toBe("failed");
        expect(batch.errorMessage).toBe("Cancelled by user");
        // completedAt marks the batch terminal, so terminal lookups still find it.
        expect(batch.completedAt).toBeInstanceOf(Date);
        expect(batch.completedAt!.getTime()).toBeGreaterThanOrEqual(before);
        expect(batch.completedAt!.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it("fails the batch's unfinished downloads and leaves the finished ones", async () => {
        const stuck = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        const job = (status: string, mbid: string) =>
            prisma.downloadJob.create({
                data: { userId: listener, subject: `${MARK} ${mbid}`, type: "album", status, targetMbid: `${MARK}-${mbid}`, discoveryBatchId: stuck.id },
            });
        await job("pending", "pending");
        await job("processing", "processing");
        await job("completed", "done");

        const res = await request(app).delete("/discover/batch").expect(200);

        expect(res.body.downloadJobsCancelled).toBe(2);
        const jobs = await prisma.downloadJob.findMany({ where: { discoveryBatchId: stuck.id } });
        const byMbid = Object.fromEntries(jobs.map((j) => [j.targetMbid, j]));
        expect(byMbid[`${MARK}-pending`]).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect(byMbid[`${MARK}-processing`]).toMatchObject({ status: "failed", error: "Cancelled by user", metadata: { cancelled: true } });
        expect(byMbid[`${MARK}-done`]).toMatchObject({ status: "completed", error: null });
    });

    it("ends the downloads through the download-job module, then fails the batch it is cancelling", async () => {
        const stuck = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        const job = await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} one`, type: "album", status: "processing", targetMbid: `${MARK}-one`, discoveryBatchId: stuck.id },
        });
        const cancel = jest.spyOn(downloadJobs, "cancelUnlessRemoveOwed");
        // Stub checkBatchCompletion (the cancel runs it in the background) so it cannot race the route's failed
        // write; the route ends the week, so its message is asserted exactly.
        const check = jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);

        await request(app).delete("/discover/batch").expect(200);

        expect(cancel).toHaveBeenCalledTimes(1);
        expect(cancel).toHaveBeenCalledWith([expect.objectContaining({ id: job.id })], "Cancelled by user");
        const settled = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(settled).toMatchObject({ status: "failed", error: "Cancelled by user" });
        // The batch is still told of the settled job even though the route ends the week itself.
        expect(check).toHaveBeenCalledWith(stuck.id);
        const batch = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } });
        expect(batch).toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
        expect(await prisma.playlist.count({ where: { userId: listener } })).toBe(0);
        cancel.mockRestore();
        check.mockRestore();
    });

    it("runs the failed-week ending once: its owner is told and the artists nothing keeps are removed", async () => {
        const stuck = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        // Stub the batch's own check (the cancel starts it in the background) so this says who ended the week.
        const check = jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
        const removals = jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists")
            .mockResolvedValue({ removed: 0, kept: 0, failed: [] });
        const emit = jest.spyOn(eventBus, "emit");

        await request(app).delete("/discover/batch").expect(200);
        await downloadJobs.whenIdle();

        const endings = emit.mock.calls
            .filter(([e]: any) => e.type === "discover:complete" && e.payload.status === "failed")
            .map(([e]: any) => [e.userId, e.payload.batchId]);
        expect(endings).toEqual([[listener, stuck.id]]);
        expect(removals).toHaveBeenCalledTimes(1);

        check.mockRestore();
        removals.mockRestore();
        emit.mockRestore();
    });

    it("leaves the week active when ending the downloads throws, so a second cancel finishes it", async () => {
        const stuck = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        const job = await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} one`, type: "album", status: "processing", targetMbid: `${MARK}-one`, discoveryBatchId: stuck.id },
        });
        const cancel = jest.spyOn(downloadJobs, "cancelUnlessRemoveOwed").mockRejectedValueOnce(new Error("db down"));

        await request(app).delete("/discover/batch").expect(500);
        // The fault hit the settle of the week's job, not some later call.
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(cancel).toHaveBeenCalledWith([expect.objectContaining({ id: job.id })], "Cancelled by user");

        // The failed write never ran: the week stays active and its job still reads as running.
        let batch = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } });
        expect(batch.status).toBe("downloading");
        expect(batch.errorMessage).toBeNull();
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("processing");

        // A second cancel, with the fault gone, ends both the job and the week.
        cancel.mockRestore();
        await request(app).delete("/discover/batch").expect(200);

        batch = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } });
        expect(batch.status).toBe("failed");
        // Either the route's "Cancelled by user" or, if checkBatchCompletion won first, its own message.
        expect(["Cancelled by user", "All downloads cancelled"]).toContain(batch.errorMessage);
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("failed");
    });

    it("keeps a cancelled batch out of the completed-only lookup behind /current", async () => {
        // The listener's last completed batch is last week's. The batch cancelled now is newer, so
        // had cancelling marked it completed, /current would show its (empty) week instead.
        await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: LAST_WEEK, targetSongCount: 5, status: "completed", completedAt: new Date(), createdAt: addWeeks(new Date(), -1) },
        });
        await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });

        await request(app).delete("/discover/batch").expect(200);
        const res = await request(app).get("/discover/current");

        expect(res.status).toBe(200);
        expect(new Date(res.body.weekStart).getTime()).toBe(LAST_WEEK.getTime());
        expect(res.body.stale).toBe(true);
    });

    it("falls back to the calendar week when the only batch was cancelled", async () => {
        await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: LAST_WEEK, targetSongCount: 5, status: "downloading" },
        });

        await request(app).delete("/discover/batch").expect(200);
        const res = await request(app).get("/discover/current");

        expect(res.status).toBe(200);
        expect(new Date(res.body.weekStart).getTime()).toBe(THIS_WEEK.getTime());
        expect(res.body.stale).toBe(false);
    });
});

describe("DELETE /discover/batch -- a queue fault after the weeks are ended", () => {
    // A one-off answer a faulting test leaves unread would carry into the next test.
    beforeEach(() => {
        jest.mocked(discoverQueue.getActive).mockReset().mockResolvedValue([]);
        jest.mocked(discoverQueue.getJobs).mockReset().mockResolvedValue([]);
    });

    const queueJob = (userId: string) => ({
        id: `${MARK}-bull`,
        data: { userId },
        remove: jest.fn().mockResolvedValue(undefined),
    });

    async function weekWithOneDownload() {
        const week = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        const job = await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} one`, type: "album", status: "processing", targetMbid: `${MARK}-one`, discoveryBatchId: week.id },
        });
        return { week, job };
    }

    async function expectEnded(weekId: string, jobId: string) {
        const batch = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: weekId } });
        expect(batch.status).toBe("failed");
        // Either the route's "Cancelled by user" or, if checkBatchCompletion won first, its own message.
        expect(["Cancelled by user", "All downloads cancelled"]).toContain(batch.errorMessage);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: jobId } }))
            .toMatchObject({ status: "failed", error: "Cancelled by user" });
    }

    it("answers 200 with the counts when listing the running generations fails, and still sweeps the queued ones", async () => {
        const { week, job } = await weekWithOneDownload();
        const queued = queueJob(listener);
        jest.mocked(discoverQueue.getActive).mockRejectedValueOnce(new Error("redis down"));
        jest.mocked(discoverQueue.getJobs).mockResolvedValueOnce([queued] as any);

        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, batchesCancelled: 1, downloadJobsCancelled: 1, jobsCancelled: 1, batchIds: [week.id] });
        expect(queued.remove).toHaveBeenCalledTimes(1);
        await expectEnded(week.id, job.id);
    });

    it("answers 200 with the counts when listing the queued generations fails, keeping the running ones it stopped", async () => {
        const { week, job } = await weekWithOneDownload();
        const running = queueJob(listener);
        jest.mocked(discoverQueue.getActive).mockResolvedValueOnce([running] as any);
        jest.mocked(discoverQueue.getJobs).mockRejectedValueOnce(new Error("redis down"));

        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, batchesCancelled: 1, downloadJobsCancelled: 1, jobsCancelled: 1 });
        await expectEnded(week.id, job.id);
    });
});

describe("DELETE /discover/batch -- a tray retry between the cancel's download stop and its week ending", () => {
    it("stops the replacement with the week, so no download of the cancelled week runs on", async () => {
        const stuck = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        const stopped = await prisma.downloadJob.create({
            data: {
                userId: listener, subject: "Brad Sucks - A Record", type: "album", status: "processing",
                targetMbid: `${MARK}-record`, discoveryBatchId: stuck.id,
                metadata: { artistName: "Brad Sucks", albumTitle: "A Record" },
            },
        });
        // The week's own check (the settles start it) owns an ending of its own; this test says who ended the week.
        const check = jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
        // The person retries the row the cancel just stopped, while the week still reads downloading.
        const realStop = simpleDownloadManager.stopAtLidarr.bind(simpleDownloadManager);
        let replacement: { id: string } | undefined;
        const stop = jest.spyOn(simpleDownloadManager, "stopAtLidarr").mockImplementation(async (jobs, opts) => {
            const answer = await realStop(jobs, opts);
            if (stop.mock.calls.length === 1) {
                const failed = await downloadJobs.findRetryable(listener, stopped.id);
                const plan = downloadJobs.planRetry(failed!);
                if (!("kind" in plan) || plan.kind !== "album") throw new Error(`no album retry: ${JSON.stringify(plan)}`);
                const outcome = await downloadJobs.retryAlbum(failed!, plan);
                if (!("replacement" in outcome)) throw new Error(`no replacement: ${JSON.stringify(outcome)}`);
                replacement = outcome.replacement;
            }
            return answer;
        });

        try {
            await request(app).delete("/discover/batch").expect(200);
            await downloadJobs.whenIdle();
        } finally {
            stop.mockRestore();
            check.mockRestore();
        }

        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } }))
            .toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: replacement!.id } }))
            .toMatchObject({ status: "failed", error: "Cancelled by user", metadata: { cancelled: true } });
        expect(await prisma.downloadJob.count({
            where: { discoveryBatchId: stuck.id, status: { in: downloadJobs.ACTIVE_STATUSES } },
        })).toBe(0);
    });
});

describe("DELETE /discover/batch -- counts only the weeks the cancel left failed", () => {
    // The playlist build's store lands while the cancel stops the week's downloads, before its `failBatch`: where
    // the build's commit lands when the cancel waits on the week's row lock.
    function completeDuringStop(weekId: string) {
        const realStop = simpleDownloadManager.stopAtLidarr.bind(simpleDownloadManager);
        return jest.spyOn(simpleDownloadManager, "stopAtLidarr").mockImplementation(async (...args) => {
            await prisma.discoveryBatch.updateMany({
                where: { id: weekId, status: "scanning" },
                data: { status: "completed", finalSongCount: 3, completedAt: new Date() },
            });
            return realStop(...args);
        });
    }

    it("answers nothing to cancel when the playlist build completed the only week first", async () => {
        const built = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "scanning" },
        });
        const stop = completeDuringStop(built.id);

        try {
            const res = await request(app).delete("/discover/batch").expect(200);

            expect(res.body).toEqual({ success: true, message: "No active batch to cancel", batchesCancelled: 0 });
        } finally {
            stop.mockRestore();
        }
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: built.id } }))
            .toMatchObject({ status: "completed", finalSongCount: 3, errorMessage: null });
    });

    it("still reports the downloads it stopped in a week the build completed first", async () => {
        const built = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "scanning" },
        });
        await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} one`, type: "album", status: "processing", targetMbid: `${MARK}-one`, discoveryBatchId: built.id },
        });
        const stop = completeDuringStop(built.id);

        try {
            const res = await request(app).delete("/discover/batch").expect(200);
            await downloadJobs.whenIdle();

            expect(res.body).toMatchObject({
                message: "Batch cancelled", batchesCancelled: 0, downloadJobsCancelled: 1, batchIds: [],
            });
        } finally {
            stop.mockRestore();
        }
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: built.id } }))
            .toMatchObject({ status: "completed", errorMessage: null });
    });

    it("counts and lists only the running week when the build completed the other first", async () => {
        const built = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: LAST_WEEK, targetSongCount: 5, status: "scanning" },
        });
        const running = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        const stop = completeDuringStop(built.id);

        try {
            const res = await request(app).delete("/discover/batch").expect(200);

            expect(res.body).toMatchObject({ message: "Batch cancelled", batchesCancelled: 1, batchIds: [running.id] });
        } finally {
            stop.mockRestore();
        }
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: built.id } }))
            .toMatchObject({ status: "completed", errorMessage: null });
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: running.id } }))
            .toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
    });

    it("counts a week its own download stop ended failed first, through the week's completion check", async () => {
        const week = await prisma.discoveryBatch.create({
            data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
        });
        await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} one`, type: "album", status: "processing", targetMbid: `${MARK}-one`, discoveryBatchId: week.id },
        });
        // The settle tells the week's check in the background; awaited here, so it lands before the cancel's write.
        const realStop = simpleDownloadManager.stopAtLidarr.bind(simpleDownloadManager);
        const stop = jest.spyOn(simpleDownloadManager, "stopAtLidarr").mockImplementation(async (...args) => {
            const answer = await realStop(...args);
            await discoverWeeklyService.checkBatchCompletion(week.id);
            return answer;
        });

        try {
            const res = await request(app).delete("/discover/batch").expect(200);
            await downloadJobs.whenIdle();

            expect(res.body).toMatchObject({ message: "Batch cancelled", batchesCancelled: 1, batchIds: [week.id] });
        } finally {
            stop.mockRestore();
        }
        // The check's own message: the cancel's `failBatch` found the week ended.
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: week.id } }))
            .toMatchObject({ status: "failed", errorMessage: "All downloads cancelled" });
    });
});
