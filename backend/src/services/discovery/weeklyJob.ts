/**
 * A person's Discover Weekly generation in the queue: queuing it (the cron and the generate route), cancelling it, and
 * the generation's own check that it was not cancelled before it makes its week.
 *
 * The job id is the user and the generation week, so the queue ignores a second add. A job that already finished this
 * week (a generation run earlier in it, or one that failed) gets a new generation id, then is put back to waiting by
 * `retry`. It is never removed first: with remove then add, a failure between the two left the week with no job.
 * A cancel removes a waiting or retry-delayed generation and marks the person's generation cancelled; a running one
 * reads the mark under the generate lock right before it makes its week, and makes none. Queuing a new generation
 * clears the mark; a job still under way is left with it, so a cancel holds until its generation has stopped.
 * Callers of `queueWeeklyJob` and `cancelWeeklyJob` hold the generate lock and pass its signal; past a lost lock
 * nothing is touched. A generation that fails for good, uncancelled, puts one notice in its owner's tray with the plain
 * reason (`weeklyJobFailed`); the next generation that makes its week clears it. A failure a later try would hit the
 * same way fails for good at once (`asFinalWhenRetryCannotHelp`); any other is left to BullMQ's next try.
 */
import { randomUUID } from "crypto";
import { UnrecoverableError, type Job } from "bullmq";
import { Prisma, type DiscoveryBatch } from "@prisma/client";
import { discoverQueue } from "../../workers/queues";
import { resolveGenerationWeekStart, weekStartKey } from "../../lib/discoveryWeek";
import { redisClient } from "../../utils/redis";
import { distributedLock, type LockWait } from "../../utils/distributedLock";
import { logger } from "../../utils/logger";
import { prisma } from "../../utils/db";
import { notificationService } from "../notificationService";
import { failureReason } from "../downloads/failureReason";

/** A queued generation: whose it is, and its own id, which its week records so a rerun of it finds that week. */
export interface WeeklyJobData {
    userId: string;
    /** New each time the generation is queued, kept across BullMQ's reruns of it; absent on jobs queued before it. */
    generationId?: string;
}

export const weeklyJobId = (userId: string, now = new Date()) =>
    `discover-weekly-${userId}-${weekStartKey(resolveGenerationWeekStart(now))}`;

/** The lock every check-and-act on a person's Discover week and its generation holds. */
export const generateLockKey = (userId: string) => `discover:generate:${userId}`;
const GENERATE_LOCK_TTL_MS = 30_000;
/** How long a generation waits for a cancel or a generate holding the lock; then it throws and BullMQ retries it. */
const GENERATE_LOCK_WAIT_MS = 30_000;

/** Runs `work` under the person's generate lock; throws the `Lock*Error`s `distributedLock.withLock` does. */
export const withGenerateLock = <T>(
    userId: string,
    work: (signal: AbortSignal) => Promise<T>,
    wait?: LockWait,
): Promise<T> => distributedLock.withLock(generateLockKey(userId), GENERATE_LOCK_TTL_MS, work, wait);

const cancelMarkKey = (userId: string) => `discover:generation-cancelled:${userId}`;
/** Longer than any generation runs; a mark nothing reads (no generation was running) expires on its own. */
const CANCEL_MARK_TTL_S = 7 * 24 * 60 * 60;

/** BullMQ's retry keeps a job's stall count (`stc`): a generation queued again would start with the last one's. */
const clearStallCount = async (jobId: string) =>
    (await discoverQueue.getBackend().client).hdel(discoverQueue.toKey(jobId), "stc");

/** What queuing answered: the week's job, and whether it was already under way, so nothing new was queued. */
export interface Queued {
    jobId: string | undefined;
    underWay: boolean;
}

/**
 * Queues (or re-queues) the user's job for this generation week, clearing a cancel mark. A job still waiting, delayed
 * or running is left as it is, with its mark: a cancelled one stops as asked, and the answer says it is under way.
 */
export async function queueWeeklyJob(userId: string, signal?: AbortSignal): Promise<Queued> {
    signal?.throwIfAborted();
    const jobId = weeklyJobId(userId);
    const existing = await discoverQueue.getJob(jobId);
    const state = await existing?.getState();
    const finished = state === "completed" || state === "failed";
    if (state && !finished && state !== "unknown") return { jobId, underWay: true };
    // The state seen above is only good while the lock is: past a lost one another request may have queued.
    signal?.throwIfAborted();
    // A mark left in place would stop the generation asked for here.
    await redisClient.del(cancelMarkKey(userId));
    if (existing && finished) {
        try {
            // A new generation: the week the finished one made is not this one's. A failure before the retry leaves
            // the finished job with the new id, which the next queue replaces.
            await existing.updateData({ userId, generationId: randomUUID() });
            await clearStallCount(jobId);
            await existing.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
            return { jobId: existing.id, underWay: false };
        } catch (error) {
            // The queue's cleanup of finished jobs may have taken it since it was looked at: there is then nothing
            // to put back, and the week gets a new job below. Any other failure leaves the job where it is.
            if (await discoverQueue.getJob(jobId)) throw error;
        }
    }
    signal?.throwIfAborted();
    const job = await discoverQueue.add("discover-weekly", { userId, generationId: randomUUID() }, { jobId });
    return { jobId: job.id, underWay: false };
}

/**
 * Cancels the person's generation: marks it cancelled, removes their waiting and retry-delayed jobs, then counts their
 * running ones. The mark stops a running one before it makes a week; one past that has its week ended by the cancel
 * route. A running job is counted only when the mark was written. A queue that cannot be listed, or a mark Redis would
 * not take, is logged and the answer says what was reached.
 */
export async function cancelWeeklyJob(userId: string, signal?: AbortSignal): Promise<{ removed: number; running: number }> {
    signal?.throwIfAborted();
    const marked = await redisClient.set(cancelMarkKey(userId), "1", "EX", CANCEL_MARK_TTL_S).then(
        () => true,
        (error) => {
            logger.warn(`[Discover Cancel] Could not mark ${userId}'s generation cancelled:`, error);
            return false;
        },
    );

    let removed = 0;
    const queued = await discoverQueue.getJobs(["waiting", "delayed"]).catch((error) => {
        logger.warn("[Discover Cancel] Could not list queued generations:", error);
        return [];
    });
    for (const job of queued) {
        if (job.data.userId !== userId) continue;
        signal?.throwIfAborted();
        try {
            await job.remove();
            removed++;
        } catch (error) {
            logger.warn(`[Discover Cancel] Failed to remove job ${job.id}:`, error);
        }
    }

    // Read after the queued sweep, so a job that started meanwhile is counted here.
    let running = 0;
    if (marked) {
        const active = await discoverQueue.getActive().catch((error) => {
            logger.warn("[Discover Cancel] Could not list running generations:", error);
            return [];
        });
        running = active.filter((job) => job.data.userId === userId).length;
    }
    return { removed, running };
}

// Every state a job not yet finished can be in; a job retried after a failure waits as delayed.
const UNFINISHED_JOB_STATES = new Set(["waiting", "active", "delayed", "prioritized", "waiting-children"]);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether the person's generation is under way: this week's job or last week's (one queued just before the week
 * turned) is waiting, running or due a retry, and it was not cancelled. It answers false once the job has completed
 * or used its last try, so a generation that failed before it made a week reads as over. Throws if Redis can't answer.
 */
export async function weeklyJobGenerating(userId: string): Promise<boolean> {
    if (await weeklyJobCancelled(userId)) return false;
    const now = Date.now();
    for (const id of [weeklyJobId(userId, new Date(now)), weeklyJobId(userId, new Date(now - WEEK_MS))]) {
        const job = await discoverQueue.getJob(id);
        if (job && UNFINISHED_JOB_STATES.has(await job.getState())) return true;
    }
    return false;
}

/** Whether the person's generation was cancelled since it was last queued. Throws when Redis cannot be asked. */
export async function weeklyJobCancelled(userId: string): Promise<boolean> {
    return (await redisClient.exists(cancelMarkKey(userId))) > 0;
}

/**
 * Runs `work` (making the week) under the person's generate lock unless their generation was cancelled, so a cancel
 * and the making cannot interleave. A held lock is waited on for up to GENERATE_LOCK_WAIT_MS, then LockHeldError is
 * thrown; Redis unavailable throws too. `work` gets the lock's signal and checks it before it commits.
 */
export async function unlessWeeklyJobCancelled<T>(
    userId: string,
    work: (signal: AbortSignal) => Promise<T>,
): Promise<{ cancelled: true } | { cancelled: false; value: T }> {
    return withGenerateLock(
        userId,
        async (signal) => {
            if (await weeklyJobCancelled(userId)) return { cancelled: true as const };
            return { cancelled: false as const, value: await work(signal) };
        },
        { waitMs: GENERATE_LOCK_WAIT_MS },
    );
}

/** A queued generation as its week is looked up: its id, else (queued before ids) its owner and when it was queued. */
export type Generation = WeeklyJobData & {
    /** The job's `timestamp`, in ms. */
    queuedAt?: number;
};

/**
 * The generation a queued job runs. A job queued before ids gets `queuedAt` only when an earlier try of it ran: with
 * none, no week can be its own, and a week made since its timestamp (kept when the job was queued again) is the earlier
 * run's. `running` says the asker is a try of the job, which BullMQ counted as started.
 */
export const generationOf = (job: Job<WeeklyJobData>, { running = false } = {}): Generation => {
    const earlierTries = (job.attemptsStarted ?? 0) - (running ? 1 : 0);
    return earlierTries > 0 ? { ...job.data, queuedAt: job.timestamp } : { ...job.data };
};

/**
 * The week the generation made, if it made one. A generation queued before ids (only while an upgrade's restart reruns
 * it) is taken to have made its owner's newest week with no id made since it was queued; one queued again whose first
 * try failed before its week is then given the earlier run's. That branch can go once no release from before
 * generation ids is upgraded from.
 */
export async function weekMadeBy(
    { userId, generationId, queuedAt }: Generation,
    db: Pick<Prisma.TransactionClient, "discoveryBatch"> = prisma,
): Promise<DiscoveryBatch | null> {
    if (generationId) return db.discoveryBatch.findUnique({ where: { generationId } });
    if (!queuedAt) return null;
    return db.discoveryBatch.findFirst({
        where: {
            userId, generationId: null, createdAt: { gte: new Date(queuedAt) },
        },
        orderBy: { createdAt: "desc" },
    });
}

/**
 * A generation that trying again cannot make, so BullMQ tries it no more; its message is written for the person. A
 * `standing` refusal holds every week until a setting changes, so its notice is not brought back each week.
 */
export class GenerationRefused extends UnrecoverableError {
    readonly standing: boolean;
    constructor(message: string, { standing = false } = {}) {
        super(message);
        this.standing = standing;
    }
}

// Missing table, missing column: the schema the code expects is not there until Kima is updated or migrated.
const SCHEMA_MISSING = new Set(["P2021", "P2022"]);

/**
 * A generation's failure as BullMQ should get it: final (a `GenerationRefused` with the person's reason) when a later
 * try in this process would fail the same way (a query Prisma would not build, a schema the database lacks, a crashed
 * query engine, which Prisma says needs a restart), else as thrown for BullMQ to try again.
 */
export function asFinalWhenRetryCannotHelp(error: unknown): unknown {
    const final = error instanceof Prisma.PrismaClientValidationError
        || error instanceof Prisma.PrismaClientRustPanicError
        || (error instanceof Prisma.PrismaClientKnownRequestError && SCHEMA_MISSING.has(error.code));
    return final ? new GenerationRefused(failureReason(error)) : error;
}

// BullMQ's reason for a job whose worker stopped holding it more often than it allows (a restart mid-run, say).
const STALLED_OUT = "job stalled more than allowable limit";
const STALLED_OUT_REASON = "Kima stopped while making it, more than once. Try again";

/** What the person is told a failed generation's reason was. */
function reasonFor(error: Error): string {
    if (error instanceof GenerationRefused) return error.message;
    if (error.message === STALLED_OUT) return STALLED_OUT_REASON;
    return failureReason(error);
}

/**
 * BullMQ's `failed` handler, with every failed try (a job that stalled past its limit too). Once no try is left (or
 * the failure is unrecoverable), the person did not cancel, and the generation made no week, tells them why in the
 * tray: a refusal's own message, else the plain reason. Never rejects; its own failure is logged.
 */
export async function weeklyJobFailed(job: Job<WeeklyJobData> | undefined, error: Error): Promise<void> {
    if (!job) return;
    try {
        const triesLeft = job.attemptsMade < (job.opts.attempts ?? 1);
        if (triesLeft && !(error instanceof UnrecoverableError)) return;
        // Read without the generate lock: the job has ended. A cancel after this read came after the failure, which
        // it did not cause, so the notice is still true.
        if (await weeklyJobCancelled(job.data.userId)) return;
        // It made its week, which tells how it went when it ends (or did already).
        if (await weekMadeBy(generationOf(job))) return;
        const standing = error instanceof GenerationRefused && error.standing;
        await notificationService.notifyDiscoverGenerationFailed(job.data.userId, reasonFor(error), !standing);
    } catch (failure) {
        logger.error(`Discover job ${job.id}: its owner could not be told it failed:`, failure);
    }
}
