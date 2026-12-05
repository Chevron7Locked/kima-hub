/**
 * Queuing a user's Discover Weekly job. The job id is the user and the generation week, so a second add is ignored by
 * the queue; a job that already finished this week is put back to waiting in one step, never removed first, so a
 * failure between the two steps cannot leave the week with no job. Real BullMQ queue on the suite's Redis, no worker
 * running.
 */
import { Worker } from "bullmq";
import { discoverQueue } from "../../../workers/queues";
import { queueConnection } from "../../../workers/queueConnection";
import { closeQueue } from "../../../__tests__/helpers/closeQueue";
import { redisClient } from "../../../utils/redis";
import { closeClient } from "../../../utils/closeRedisClient";
import { distributedLock } from "../../../utils/distributedLock";
import {
    cancelWeeklyJob,
    generateLockKey,
    queueWeeklyJob,
    unlessWeeklyJobCancelled,
    weeklyJobCancelled,
    weeklyJobGenerating,
    weeklyJobId,
} from "../weeklyJob";

const USER = "zz-weeklyJob-user";
const jobId = weeklyJobId(USER);
const TOKEN = "weekly-job-test";

// Takes jobs off the queue by hand, as a worker would, without processing any.
let worker: Worker;

beforeAll(async () => {
    worker = new Worker("discover-weekly-v2", async () => undefined, { connection: queueConnection(), autorun: false });
    await worker.waitUntilReady();
});

afterAll(async () => {
    await worker.close();
    await closeQueue(discoverQueue);
    await closeClient(redisClient);
});

async function clear() {
    const job = await discoverQueue.getJob(jobId);
    if (job) await job.remove().catch(() => undefined);
}
beforeEach(clear);
afterEach(clear);

/** A job for this week's id, run by hand to `state` ("completed" or "failed"). */
async function finishedJob(state: "completed" | "failed") {
    // Last in, first out: other suites of the run share this queue and may have a job waiting, and this one must be the
    // next the worker takes.
    const job = await discoverQueue.add("discover-weekly", { userId: USER }, { jobId, attempts: 1, lifo: true });
    const taken = await worker.getNextJob(TOKEN);
    expect(taken?.id).toBe(job.id);
    if (state === "completed") await taken!.moveToCompleted({}, TOKEN, false);
    else await taken!.moveToFailed(new Error("boom"), TOKEN, false);
    expect(await job.getState()).toBe(state);
    return job;
}

it("adds the job under the user's week id when there is none", async () => {
    const queued = await queueWeeklyJob(USER);

    expect(queued).toEqual({ jobId, underWay: false });
    expect(jobId).toMatch(/^discover-weekly-zz-weeklyJob-user-\d{4}-\d{2}-\d{2}$/);
    expect(await (await discoverQueue.getJob(jobId))!.getState()).toBe("waiting");
    expect((await discoverQueue.getJob(jobId))!.data).toEqual({ userId: USER, generationId: expect.any(String) });
});

it.each(["completed", "failed"] as const)("puts a %s job of this week back to waiting, with its attempts reset, and never removes it", async (state) => {
    const finished = await finishedJob(state);
    const remove = jest.spyOn(finished.constructor.prototype, "remove");

    const queued = await queueWeeklyJob(USER);

    expect(queued).toEqual({ jobId, underWay: false });
    const again = await discoverQueue.getJob(jobId);
    expect(again).not.toBeNull();
    expect(await again!.getState()).toBe("waiting");
    expect(again!.attemptsMade).toBe(0);
    expect(again!.data).toEqual({ userId: USER, generationId: expect.any(String) });
    expect(remove).not.toHaveBeenCalled();
    remove.mockRestore();
});

it("gives a finished generation queued again a new generation id, so it makes its own week", async () => {
    const finished = await finishedJob("completed");
    await finished.updateData({ userId: USER, generationId: "the-first-generation" });

    await queueWeeklyJob(USER);

    const again = (await discoverQueue.getJob(jobId))!.data;
    expect(again).toEqual({ userId: USER, generationId: expect.any(String) });
    expect(again.generationId).not.toBe("the-first-generation");
});

it("gives a finished generation queued again the whole stall allowance, not what the last one used", async () => {
    const finished = await finishedJob("completed");
    // What BullMQ's stalled check wrote when Kima restarted while the finished generation ran.
    await (await discoverQueue.getBackend().client).hset(discoverQueue.toKey(jobId), { stc: 1 });
    expect((await discoverQueue.getJob(jobId))!.stalledCounter).toBe(1);

    await queueWeeklyJob(USER);

    expect((await discoverQueue.getJob(jobId))!.stalledCounter).toBe(0);
    expect(finished.id).toBe(jobId);
});

it("leaves the finished job in place when putting it back fails, so the week still has its job", async () => {
    const finished = await finishedJob("completed");
    jest.spyOn(finished.constructor.prototype, "retry").mockRejectedValueOnce(new Error("redis down"));

    await expect(queueWeeklyJob(USER)).rejects.toThrow("redis down");

    expect(await discoverQueue.getJob(jobId)).not.toBeNull();
    jest.restoreAllMocks();
});

it("adds the job again when the finished one was evicted from the queue between looking at it and putting it back", async () => {
    const finished = await finishedJob("completed");
    jest.spyOn(finished.constructor.prototype, "retry").mockImplementationOnce(async function (this: { remove(): Promise<void> }) {
        // The queue's removeOnComplete cleanup takes the job, and the retry finds nothing to move.
        await this.remove();
        throw new Error("Missing key for job to retry");
    });

    const queued = await queueWeeklyJob(USER);

    expect(queued).toEqual({ jobId, underWay: false });
    expect(await (await discoverQueue.getJob(jobId))!.getState()).toBe("waiting");
    jest.restoreAllMocks();
});

it("leaves a job that is waiting alone, and answers it under way", async () => {
    await discoverQueue.add("discover-weekly", { userId: USER }, { jobId });

    expect(await queueWeeklyJob(USER)).toEqual({ jobId, underWay: true });

    expect(await (await discoverQueue.getJob(jobId))!.getState()).toBe("waiting");
    expect(await discoverQueue.getJobCountByTypes("waiting")).toBeGreaterThanOrEqual(1);
});

it("leaves a running generation's cancel in place and answers it under way, so the cancel still stops it", async () => {
    const job = await discoverQueue.add("discover-weekly", { userId: USER }, { jobId, lifo: true });
    const taken = await worker.getNextJob(TOKEN);
    expect(taken?.id).toBe(job.id);
    try {
        await cancelWeeklyJob(USER);

        expect(await queueWeeklyJob(USER)).toEqual({ jobId, underWay: true });

        expect(await weeklyJobCancelled(USER)).toBe(true);
        expect(await job.getState()).toBe("active");
    } finally {
        await taken!.moveToCompleted({}, TOKEN, false);
        await queueWeeklyJob(USER); // clears the mark
    }
});

it("changes nothing when the lock it runs under was lost before the job was touched", async () => {
    const finished = await finishedJob("completed");
    const lost = new AbortController();
    lost.abort(new Error("lock lost"));

    await expect(queueWeeklyJob(USER, lost.signal)).rejects.toThrow("lock lost");

    expect(await finished.getState()).toBe("completed");
});

it("adds nothing when the lock it runs under was lost before the add", async () => {
    const lost = new AbortController();
    lost.abort(new Error("lock lost"));

    await expect(queueWeeklyJob(USER, lost.signal)).rejects.toThrow("lock lost");

    expect(await discoverQueue.getJob(jobId)).toBeUndefined();
});

describe("whether the person's generation is under way", () => {
    it("is not with no job this week", async () => {
        expect(await weeklyJobGenerating(USER)).toBe(false);
    });

    it("is while the job waits, runs, or waits to be tried again", async () => {
        const job = await discoverQueue.add(
            "discover-weekly", { userId: USER }, { jobId, attempts: 2, backoff: { type: "fixed", delay: 60_000 }, lifo: true },
        );
        expect(await weeklyJobGenerating(USER)).toBe(true);

        const taken = await worker.getNextJob(TOKEN);
        expect(taken?.id).toBe(job.id);
        expect(await weeklyJobGenerating(USER)).toBe(true);

        await taken!.moveToFailed(new Error("No recommendations found"), TOKEN, false);
        expect(await job.getState()).toBe("delayed");
        expect(await weeklyJobGenerating(USER)).toBe(true);
    });

    it.each(["completed", "failed"] as const)("is not once the job has %s", async (state) => {
        await finishedJob(state);

        expect(await weeklyJobGenerating(USER)).toBe(false);
    });

    it("is not once it was cancelled, though its job still runs until it reads the cancel", async () => {
        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId, attempts: 1, lifo: true });
        const taken = await worker.getNextJob(TOKEN);
        try {
            await cancelWeeklyJob(USER);

            expect(await taken!.getState()).toBe("active");
            expect(await weeklyJobGenerating(USER)).toBe(false);
        } finally {
            await taken!.moveToFailed(new Error("cancelled"), TOKEN, false);
            await queueWeeklyJob(USER); // clears the mark
        }
    });

    it("is while a job queued in the week before is still under way", async () => {
        const lastWeek = weeklyJobId(USER, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId: lastWeek });
        try {
            expect(await weeklyJobGenerating(USER)).toBe(true);
        } finally {
            await (await discoverQueue.getJob(lastWeek))?.remove();
        }
    });
});

describe("cancelling the person's generation", () => {
    const OTHER = "zz-weeklyJob-other";
    const otherJobId = weeklyJobId(OTHER);

    afterEach(async () => {
        const other = await discoverQueue.getJob(otherJobId);
        if (other) await other.remove().catch(() => undefined);
        await clear();
        await queueWeeklyJob(USER); // clears the mark a test left
        await clear();
    });

    it("marks the person's generation cancelled, and queueing it again clears the mark", async () => {
        expect(await weeklyJobCancelled(USER)).toBe(false);

        await cancelWeeklyJob(USER);
        expect(await weeklyJobCancelled(USER)).toBe(true);
        expect(await weeklyJobCancelled(OTHER)).toBe(false);

        await queueWeeklyJob(USER);
        expect(await weeklyJobCancelled(USER)).toBe(false);
    });

    it("removes the person's waiting generation and leaves another person's", async () => {
        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId });
        await discoverQueue.add("discover-weekly", { userId: OTHER }, { jobId: otherJobId });

        const answer = await cancelWeeklyJob(USER);

        expect(answer).toEqual({ removed: 1, running: 0 });
        expect(await discoverQueue.getJob(jobId)).toBeUndefined();
        expect(await (await discoverQueue.getJob(otherJobId))!.getState()).toBe("waiting");
    });

    it("removes the person's generation waiting out a retry delay", async () => {
        const job = await discoverQueue.add("discover-weekly", { userId: USER }, { jobId, delay: 60_000 });
        expect(await job.getState()).toBe("delayed");

        expect(await cancelWeeklyJob(USER)).toEqual({ removed: 1, running: 0 });
        expect(await discoverQueue.getJob(jobId)).toBeUndefined();
    });

    it("counts the person's running generation and leaves it running, for the mark to stop", async () => {
        const job = await discoverQueue.add("discover-weekly", { userId: USER }, { jobId, lifo: true });
        const taken = await worker.getNextJob(TOKEN);
        expect(taken?.id).toBe(job.id);
        const moveToFailed = jest.spyOn(job.constructor.prototype, "moveToFailed");

        const answer = await cancelWeeklyJob(USER);

        expect(answer).toEqual({ removed: 0, running: 1 });
        expect(moveToFailed).not.toHaveBeenCalled();
        expect(await job.getState()).toBe("active");
        expect(await weeklyJobCancelled(USER)).toBe(true);
        moveToFailed.mockRestore();
        await taken!.moveToCompleted({}, TOKEN, false);
    });

    it("counts a waiting generation a worker took between the listing and its removal as running", async () => {
        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId, lifo: true });
        const listQueued = discoverQueue.getJobs.bind(discoverQueue);
        let taken: Awaited<ReturnType<typeof worker.getNextJob>>;
        jest.spyOn(discoverQueue, "getJobs").mockImplementationOnce(async (...args) => {
            const listed = await listQueued(...args);
            taken = await worker.getNextJob(TOKEN);
            return listed;
        });

        try {
            expect(await cancelWeeklyJob(USER)).toEqual({ removed: 0, running: 1 });
        } finally {
            // A taken job left active would stay locked into the next test's queue.
            await taken!.moveToCompleted({}, TOKEN, false);
        }
    });

    it("does not count a running generation when the mark could not be written, since nothing will stop it", async () => {
        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId, lifo: true });
        const taken = await worker.getNextJob(TOKEN);
        jest.spyOn(redisClient, "set").mockRejectedValueOnce(new Error("redis down"));

        const answer = await cancelWeeklyJob(USER);

        expect(answer).toEqual({ removed: 0, running: 0 });
        jest.restoreAllMocks();
        await taken!.moveToCompleted({}, TOKEN, false);
    });

    it("answers what it reached when listing the queue fails", async () => {
        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId });
        jest.spyOn(discoverQueue, "getActive").mockRejectedValueOnce(new Error("redis down"));

        expect(await cancelWeeklyJob(USER)).toEqual({ removed: 1, running: 0 });
        jest.restoreAllMocks();

        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId });
        jest.spyOn(discoverQueue, "getJobs").mockRejectedValueOnce(new Error("redis down"));
        expect(await cancelWeeklyJob(USER)).toEqual({ removed: 0, running: 0 });
        expect(await (await discoverQueue.getJob(jobId))!.getState()).toBe("waiting");
        jest.restoreAllMocks();
    });

    it("touches nothing when the lock it runs under was lost", async () => {
        await discoverQueue.add("discover-weekly", { userId: USER }, { jobId });
        const lost = new AbortController();
        lost.abort(new Error("lock lost"));

        await expect(cancelWeeklyJob(USER, lost.signal)).rejects.toThrow("lock lost");

        expect(await weeklyJobCancelled(USER)).toBe(false);
        expect(await (await discoverQueue.getJob(jobId))!.getState()).toBe("waiting");
    });
});

describe("making the week unless the generation was cancelled", () => {
    afterEach(async () => {
        await queueWeeklyJob(USER);
        await clear();
    });

    it("runs the work under the person's generate lock when no cancel is marked", async () => {
        const held: boolean[] = [];
        const answer = await unlessWeeklyJobCancelled(USER, async () => {
            held.push(await distributedLock.isHeld(generateLockKey(USER)));
            return "made";
        });

        expect(answer).toEqual({ cancelled: false, value: "made" });
        expect(held).toEqual([true]);
        expect(await distributedLock.isHeld(generateLockKey(USER))).toBe(false);
    });

    it("runs nothing when a cancel is marked", async () => {
        await cancelWeeklyJob(USER);
        const work = jest.fn();

        expect(await unlessWeeklyJobCancelled(USER, work)).toEqual({ cancelled: true });
        expect(work).not.toHaveBeenCalled();
    });

    it("waits for a cancel holding the lock, then reads the mark it set", async () => {
        const taken = await distributedLock.acquire(generateLockKey(USER), 30_000);
        if (taken.outcome !== "acquired") throw new Error("lock not taken");
        const work = jest.fn();

        const answer = unlessWeeklyJobCancelled(USER, work);
        await new Promise((resolve) => setTimeout(resolve, 700));
        await cancelWeeklyJob(USER);
        await taken.lease.release();

        expect(await answer).toEqual({ cancelled: true });
        expect(work).not.toHaveBeenCalled();
    });

    it("waits for a held lock and runs the work once it is free", async () => {
        const taken = await distributedLock.acquire(generateLockKey(USER), 30_000);
        if (taken.outcome !== "acquired") throw new Error("lock not taken");

        const answer = unlessWeeklyJobCancelled(USER, async () => "made");
        await new Promise((resolve) => setTimeout(resolve, 700));
        await taken.lease.release();

        expect(await answer).toEqual({ cancelled: false, value: "made" });
    });
});
