/**
 * A person's Discover Weekly generation that fails for good tells them why in the notification tray; a try BullMQ will
 * run again, a generation they cancelled, or one that made its week before it failed, tells them nothing, and a later
 * generation that makes its week clears the notice. It is BullMQ's `failed` handler, so it takes a missing job and
 * never rejects. Real BullMQ queue on the suite's Redis and the suite DB; no worker runs the jobs.
 */
import { UnrecoverableError, Worker } from "bullmq";
import { discoverQueue } from "../../../workers/queues";
import { queueConnection } from "../../../workers/queueConnection";
import { closeQueue } from "../../../__tests__/helpers/closeQueue";
import { redisClient } from "../../../utils/redis";
import { closeClient } from "../../../utils/closeRedisClient";
import { prisma } from "../../../utils/db";
import { UserFacingError } from "../../../utils/errors";
import { notificationService } from "../../notificationService";
import * as systemSettings from "../../../utils/systemSettings";
import { ACQUIRE_REFUSED } from "../../../utils/acquirePermission";
import { processDiscoverWeekly } from "../../../workers/processors/discoverProcessor";
import {
    cancelWeeklyJob, GenerationRefused, queueWeeklyJob, weeklyJobFailed, weeklyJobId,
} from "../weeklyJob";

const USER = "zz-weeklyJobFailed-user";
const jobId = weeklyJobId(USER);
const TOKEN = "weekly-job-failed-test";
let worker: Worker;

beforeAll(async () => {
    worker = new Worker("discover-weekly-v2", async () => undefined, { connection: queueConnection(), autorun: false });
    await worker.waitUntilReady();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await worker.close();
    await closeQueue(discoverQueue);
    await closeClient(redisClient);
});

async function clear() {
    const job = await discoverQueue.getJob(jobId);
    if (job) await job.remove().catch(() => undefined);
    await prisma.notification.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
}
beforeEach(clear);
afterEach(async () => {
    jest.restoreAllMocks();
    await clear();
});

/** This week's job with `attempts` tries, taken and failed once with `error`, as BullMQ hands it to `failed`. */
async function failedTry(error: Error, attempts: number, generationId: string | null = "a-generation") {
    await discoverQueue.add(
        "discover-weekly",
        { userId: USER, ...(generationId && { generationId }) },
        { jobId, attempts, backoff: { type: "fixed", delay: 60_000 }, lifo: true },
    );
    const taken = await worker.getNextJob(TOKEN);
    expect(taken?.id).toBe(jobId);
    await taken!.moveToFailed(error, TOKEN, false);
    return taken!;
}

const notices = () => prisma.notification.findMany({ where: { userId: USER } });

describe("a Discover Weekly generation that fails", () => {
    it("tells its owner why once its last try fails", async () => {
        const error = new UserFacingError("Discover needs some listening history first");
        await weeklyJobFailed(await failedTry(error, 1), error);

        expect(await notices()).toEqual([
            expect.objectContaining({
                type: "error",
                title: "Discover Weekly was not made",
                message: "Discover needs some listening history first",
                groupKey: "discover-generation-failed",
            }),
        ]);
    });

    it("tells nothing while BullMQ will try it again", async () => {
        const error = new Error("boom");
        await weeklyJobFailed(await failedTry(error, 3), error);

        expect(await notices()).toEqual([]);
    });

    it("tells at once for a failure BullMQ will not try again", async () => {
        const error = new UnrecoverableError("boom");
        await weeklyJobFailed(await failedTry(error, 3), error);

        expect(await notices()).toHaveLength(1);
    });

    it("tells at once, with its reason for the person, for a generation that was refused", async () => {
        const error = new GenerationRefused("Discover Weekly is turned off in your Discover settings");
        await weeklyJobFailed(await failedTry(error, 3), error);

        expect(await notices()).toEqual([
            expect.objectContaining({ message: "Discover Weekly is turned off in your Discover settings" }),
        ]);
    });

    it("tells a member who may not download once, not again each week after they cleared it", async () => {
        jest.spyOn(systemSettings, "getSystemSettings").mockResolvedValue({ allowMemberAcquire: false } as never);
        const refusal = await processDiscoverWeekly({ id: jobId, data: { userId: USER } } as never).then(
            () => { throw new Error("a member who may not download was not refused"); },
            (error: Error) => error,
        );
        await weeklyJobFailed(await failedTry(refusal, 3), refusal);
        const [told] = await notices();
        await notificationService.clear(told.id, USER);

        await (await discoverQueue.getJob(jobId))!.remove();
        await weeklyJobFailed(await failedTry(refusal, 3), refusal);

        expect(await notices()).toEqual([expect.objectContaining({ message: ACQUIRE_REFUSED, cleared: true })]);
    });

    it("says the server stopped while making it, for a generation BullMQ failed for stalling too often", async () => {
        const error = new UnrecoverableError("job stalled more than allowable limit");
        await weeklyJobFailed(await failedTry(error, 3), error);

        expect(await notices()).toEqual([
            expect.objectContaining({ message: "Kima stopped while making it, more than once. Try again" }),
        ]);
    });

    it("tells nothing when the generation made its week before it failed", async () => {
        await prisma.discoveryBatch.create({
            data: { userId: USER, generationId: "made-its-week", weekStart: new Date(), targetSongCount: 2 },
        });
        const error = new Error("database blip");
        await weeklyJobFailed(await failedTry(error, 1, "made-its-week"), error);

        expect(await notices()).toEqual([]);
    });

    it("tells nothing when a generation queued before generations had ids made its week since", async () => {
        const job = await failedTry(new Error("database blip"), 1, null);
        await prisma.discoveryBatch.create({ data: { userId: USER, weekStart: new Date(), targetSongCount: 2 } });

        await weeklyJobFailed(job, new Error("database blip"));

        expect(await notices()).toEqual([]);
    });

    it("asked about a job BullMQ no longer has, tells nothing", async () => {
        await expect(weeklyJobFailed(undefined, new Error("boom"))).resolves.toBeUndefined();

        expect(await notices()).toEqual([]);
    });

    it("never rejects: a notice that cannot be written is logged", async () => {
        const error = new Error("boom");
        const job = await failedTry(error, 1);
        jest.spyOn(notificationService, "notifyDiscoverGenerationFailed").mockRejectedValueOnce(new Error("db down"));

        await expect(weeklyJobFailed(job, error)).resolves.toBeUndefined();
    });

    it("gives the plain reason, not the server's own error text", async () => {
        const error = new Error("Invalid `prisma.discoveryBatch.create()` invocation");
        await weeklyJobFailed(await failedTry(error, 1), error);

        expect((await notices())[0].message).toBe("Something went wrong on the server; the log has the details");
    });

    it("tells nothing when its owner cancelled it", async () => {
        const error = new Error("boom");
        const job = await failedTry(error, 1);
        await cancelWeeklyJob(USER);
        try {
            await weeklyJobFailed(job, error);

            expect(await notices()).toEqual([]);
        } finally {
            await queueWeeklyJob(USER); // clears the mark
        }
    });

    it("is cleared from the tray by a later generation that makes its week", async () => {
        const error = new Error("boom");
        await weeklyJobFailed(await failedTry(error, 1), error);
        expect(await notices()).toHaveLength(1);

        await notificationService.resolveDiscoverGenerationFailed(USER);

        expect(await notices()).toEqual([]);
    });
});
