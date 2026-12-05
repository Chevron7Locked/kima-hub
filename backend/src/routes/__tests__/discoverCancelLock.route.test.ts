/**
 * DELETE /discover/batch runs under the person's generate lock, as /generate and the retry do: a held lock answers
 * 409 and cancels nothing, Redis unavailable answers 503, and a generate that arrives while a cancel holds the lock
 * is refused, so it cannot clear the cancel mark and start the week just cancelled. The cancel marks the generation
 * first, so one whose week ending throws has still stopped it. With no active week the cancel still stops a queued or
 * running generation. Real database, router and Redis lock; the Bull queue is stood in.
 */

jest.mock("../../middleware/auth", () => ({
    ...jest.requireActual("../../middleware/auth"),
    requireAuthOrToken: (_req: any, _res: any, next: any) => next(),
    requireAdmin: (_req: any, _res: any, next: any) => next(),
    requireAcquirePermission: (_req: any, _res: any, next: any) => next(),
}));

jest.mock("../../workers/queues", () => require("./helpers/discoverMocks").discoverQueuesMock());

import express from "express";
import request from "supertest";
import { startOfWeek } from "date-fns";
import discoverRoutes from "../discover";
import { prisma } from "../../utils/db";
import { WEEK_STARTS_ON } from "../../lib/discoveryWeek";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { distributedLock } from "../../utils/distributedLock";
import { LockUnavailableError } from "../../utils/lockErrors";
import { generateLockKey, weeklyJobCancelled } from "../../services/discovery/weeklyJob";
import { discoverWeeklyService } from "../../services/discoverWeekly";
import { mountAsServer } from "./helpers/serverMount";
import { discoverQueue } from "../../workers/queues";

const MARK = "zz-cancel-lock";
let listener: string;

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
    req.user = { id: listener, username: `${MARK}-listener`, role: "user" };
    next();
});
mountAsServer(app, "/discover", discoverRoutes, "/api/discover");

const THIS_WEEK = startOfWeek(new Date(), { weekStartsOn: WEEK_STARTS_ON });

async function cleanup() {
    await prisma.user.deleteMany({ where: { username: { startsWith: MARK } } });
}

beforeAll(cleanup);
afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
    await closeClient(redisClient);
});

beforeEach(async () => {
    await cleanup();
    listener = (await prisma.user.create({ data: { username: `${MARK}-listener`, passwordHash: "x" } })).id;
    jest.mocked(discoverQueue.getActive).mockReset().mockResolvedValue([]);
    jest.mocked(discoverQueue.getJobs).mockReset().mockResolvedValue([]);
    jest.mocked(discoverQueue.getJob).mockReset().mockResolvedValue(undefined);
    jest.mocked(discoverQueue.add).mockReset().mockResolvedValue({ id: `${MARK}-job` } as any);
    // The week's own check runs in the background after a cancel; it is not under test.
    jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
});
afterEach(async () => {
    jest.restoreAllMocks();
    // The cancel mark is the cancel's own record in Redis; a test that set one clears it.
    await redisClient.del(`discover:generation-cancelled:${listener}`);
});

const activeWeek = () =>
    prisma.discoveryBatch.create({
        data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
    });
const statusOf = async (id: string) => (await prisma.discoveryBatch.findUniqueOrThrow({ where: { id } })).status;
const queueJob = (userId: string) => ({ id: `${MARK}-bull`, data: { userId }, remove: jest.fn().mockResolvedValue(undefined) });

describe("DELETE /discover/batch -- the generate lock", () => {
    it("answers 409 and cancels nothing while the lock is held", async () => {
        const week = await activeWeek();
        const taken = await distributedLock.acquire(generateLockKey(listener), 30_000);
        if (taken.outcome !== "acquired") throw new Error("lock not taken");
        try {
            const res = await request(app).delete("/discover/batch");

            expect(res.status).toBe(409);
            expect(res.body.code).toBe("LOCK_CONFLICT");
            expect(await statusOf(week.id)).toBe("downloading");
            expect(await weeklyJobCancelled(listener)).toBe(false);
        } finally {
            await taken.lease.release();
        }
    });

    it("answers 503 and cancels nothing when the lock cannot be taken", async () => {
        const week = await activeWeek();
        jest.spyOn(distributedLock, "withLock").mockRejectedValueOnce(new LockUnavailableError("redis down"));

        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(503);
        expect(res.body.code).toBe("LOCK_UNAVAILABLE");
        expect(await statusOf(week.id)).toBe("downloading");
    });

    it("refuses a generate that arrives mid-cancel, so the week just cancelled is not queued again", async () => {
        const week = await activeWeek();
        // The cancel is held as it ends the week, after its sweep; a generate would otherwise clear the mark.
        let letGo!: () => void;
        const ending = new Promise<void>((resolve) => (letGo = resolve));
        const failBatch = discoverWeeklyService.failBatch.bind(discoverWeeklyService);
        let reached = false;
        jest.spyOn(discoverWeeklyService, "failBatch").mockImplementationOnce(async (...args) => {
            reached = true;
            await ending;
            return failBatch(...args);
        });

        const cancel = request(app).delete("/discover/batch").then((res) => res);
        for (let i = 0; i < 200 && !reached; i++) await new Promise((r) => setTimeout(r, 10));
        expect(reached).toBe(true);

        const generate = await request(app).post("/discover/generate");
        letGo();

        expect(generate.status).toBe(409);
        expect(discoverQueue.add).not.toHaveBeenCalled();
        expect((await cancel).status).toBe(200);
        expect(await statusOf(week.id)).toBe("failed");
        expect(await weeklyJobCancelled(listener)).toBe(true);

        // Once the cancel answered, a generate goes through and clears the mark.
        expect((await request(app).post("/discover/generate")).status).toBe(200);
        expect(discoverQueue.add).toHaveBeenCalledTimes(1);
        expect(await weeklyJobCancelled(listener)).toBe(false);
    });
});

describe("DELETE /discover/batch -- a cancel that fails partway", () => {
    it("has still stopped the generation when ending its week throws", async () => {
        await activeWeek();
        jest.spyOn(discoverWeeklyService, "failBatch").mockRejectedValueOnce(new Error("database blip"));

        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(500);
        // A generation waiting on the lock reads the mark and makes no week the person cancelled.
        expect(await weeklyJobCancelled(listener)).toBe(true);
    });
});

describe("DELETE /discover/batch -- with no active week", () => {
    it("removes a queued generation and answers Batch cancelled", async () => {
        const queued = queueJob(listener);
        jest.mocked(discoverQueue.getJobs).mockResolvedValueOnce([queued, queueJob("someone-else")] as any);

        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, message: "Batch cancelled", batchesCancelled: 0, jobsCancelled: 1 });
        expect(queued.remove).toHaveBeenCalledTimes(1);
    });

    it("stops a running generation and answers Batch cancelled", async () => {
        jest.mocked(discoverQueue.getActive).mockResolvedValueOnce([queueJob(listener)] as any);

        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, message: "Batch cancelled", batchesCancelled: 0, jobsCancelled: 1 });
        expect(await weeklyJobCancelled(listener)).toBe(true);
    });

    it("answers No active batch to cancel when there is nothing to stop", async () => {
        const res = await request(app).delete("/discover/batch");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, message: "No active batch to cancel", batchesCancelled: 0 });
    });
});
