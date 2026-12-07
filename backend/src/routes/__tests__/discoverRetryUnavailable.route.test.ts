/**
 * POST /discover/retry-unavailable downloads the albums, saves the counts, then
 * hands the batch to checkBatchCompletion, which waits for Lidarr imports. It
 * never marks the batch completed itself, and any crash in the background work
 * ends the week through the one failed-week move ("Retry processing crashed").
 * Real database and router; the download and the completion flow are stood in
 * for, since they talk to Lidarr, as is the ending's own artist pass.
 */

// Sign-in is passed through; the app below sets the user.
jest.mock("../../middleware/auth", () => ({
    ...jest.requireActual("../../middleware/auth"),
    requireAuthOrToken: (_req: any, _res: any, next: any) => next(),
    requireAdmin: (_req: any, _res: any, next: any) => next(),
    requireAcquirePermission: (_req: any, _res: any, next: any) => next(),
}));

// The queues are only here to see that no scan is asked for.
jest.mock("../../workers/queues", () => require("./helpers/discoverMocks").discoverQueuesMock());

// The two services the background job needs: acquireAlbum drives the loop,
// checkBatchCompletion is where the batch is handed off. Only the handoff is
// stood in for below: a crash ends the week through the real failed-week move.
const mockAcquireAlbum = jest.fn();
const mockCheckBatchCompletion = jest.fn();
jest.mock("../../services/acquisitionService", () => ({
    acquisitionService: { acquireAlbum: mockAcquireAlbum },
}));

import express from "express";
import request from "supertest";
import { addWeeks, startOfWeek } from "date-fns";
import discoverRoutes from "../discover";
import { prisma } from "../../utils/db";
import { WEEK_STARTS_ON } from "../../lib/discoveryWeek";
import * as discoverArtistCleanup from "../../services/discovery/discoverArtistCleanup";
import { eventBus } from "../../services/eventBus";
import { discoverWeeklyService } from "../../services/discoverWeekly";
import { useMidWeekClock } from "./helpers/midWeekClock";
import { scanQueue } from "../../workers/queues";
import { logger } from "../../utils/logger";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";
import { UNEXPECTED_FAILURE } from "../../services/downloads/failureReason";
import { distributedLock } from "../../utils/distributedLock";
import { LockUnavailableError } from "../../utils/lockErrors";
import { generateLockKey, weekMadeBy } from "../../services/discovery/weeklyJob";

const MARK = "zz-retry";
let listener: string;

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
    req.user = { id: listener, username: `${MARK}-listener`, role: "user" };
    next();
});
mountAsServer(app, "/discover", discoverRoutes, "/api/discover");

useMidWeekClock();

// The listener's latest completed batch is last week's, so that is the week the retry works on.
const WEEK = addWeeks(startOfWeek(new Date(), { weekStartsOn: WEEK_STARTS_ON }), -1);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The background work runs after the response, so poll until `predicate` holds. */
async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 3_000): Promise<void> {
    for (let i = 0; i < timeoutMs / 10; i++) {
        if (await predicate()) return;
        await sleep(10);
    }
    throw new Error(`waitFor timed out: ${label}`);
}

const handedOff = () => mockCheckBatchCompletion.mock.calls.length > 0;

// The route answers, then works on in the background with nothing to await. Its last act is one of two things: the
// "handed to completion flow" line, or the crash handler's write of the failed status. Every case waits for that
// before its cleanup deletes the user and the batch, so no background write lands on a deleted batch.
let started: string | undefined;
let infoLog: jest.SpyInstance;
let artistPass: jest.SpyInstance;

/** Posts the retry, checks the answer, and remembers the batch whose background work the case must outlast. */
async function retry() {
    const res = await request(app).post("/discover/retry-unavailable");
    expect(res.status).toBe(200); // response already sent before background work
    if (res.body.batchId) started = res.body.batchId;
    return res;
}

const backgroundFinished = async (batchId: string) =>
    infoLog.mock.calls.some(([line]) => String(line).includes(`Batch ${batchId} handed to completion flow`)) ||
    (await batchRow(batchId)).errorMessage === "Retry processing crashed";
const batchRow = (id: string) => prisma.discoveryBatch.findUniqueOrThrow({ where: { id } });

async function cleanup() {
    await prisma.user.deleteMany({ where: { username: { startsWith: MARK } } });
    await prisma.album.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { name: { startsWith: MARK } } });
}

const unavailable = (albumMbid: string, albumTitle: string) =>
    prisma.unavailableAlbum.create({
        data: {
            userId: listener,
            albumMbid,
            artistMbid: `${MARK}-art-mbid`,
            artistName: `${MARK} Aphex Twin`,
            albumTitle: `${MARK} ${albumTitle}`,
            similarity: 0.88,
            tier: "core",
            weekStartDate: WEEK,
        },
    });

/** The listener, a completed batch from last week, and the albums the retry should queue. */
async function seed(albums: Array<[mbid: string, title: string]>) {
    await prisma.discoveryBatch.create({
        data: { userId: listener, weekStart: WEEK, targetSongCount: 5, status: "completed", completedAt: new Date() },
    });
    for (const [mbid, title] of albums) await unavailable(mbid, title);
}

const ONE: Array<[string, string]> = [[`${MARK}-mbid-aaa`, "Drukqs"]];
const TWO: Array<[string, string]> = [...ONE, [`${MARK}-mbid-bbb`, "Windowlicker"]];

beforeAll(cleanup);
afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
});

beforeEach(async () => {
    await cleanup();
    listener = (await prisma.user.create({ data: { username: `${MARK}-listener`, passwordHash: "x" } })).id;
    mockAcquireAlbum.mockReset();
    mockCheckBatchCompletion.mockReset();
    jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockImplementation(mockCheckBatchCompletion);
    // The real ending asks Lidarr to remove what nothing keeps; only its answer is stood in for.
    artistPass = jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists").mockResolvedValue({ removed: 0, kept: 0, failed: [] });
    (scanQueue.add as jest.Mock).mockClear();
    infoLog = jest.spyOn(logger, "info"); // not silenced: it is how the case sees the background work end
    started = undefined;
});

afterEach(async () => {
    try {
        if (started) await waitFor(() => backgroundFinished(started!), "background work finished");
    } finally {
        infoLog.mockRestore();
        jest.restoreAllMocks();
    }
});

describe("POST /discover/retry-unavailable -- routes through checkBatchCompletion", () => {
    it("catches a rejected checkBatchCompletion and marks the batch failed", async () => {
        const logged = expectLog("error");
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockRejectedValue(new Error("reconcile exploded"));
        const emitted = jest.spyOn(eventBus, "emit");

        const res = await retry();

        // The week is failed, then its owner is told and its artists asked: wait for the whole ending, not the write.
        await waitFor(
            async () =>
                artistPass.mock.calls.length > 0 &&
                (await batchRow(res.body.batchId)).status === "failed",
            "batch marked failed"
        );

        const batch = await batchRow(res.body.batchId);
        expect(batch.errorMessage).toBe("Retry processing crashed");
        expect(batch.completedAt).toBeInstanceOf(Date);
        // The crash ends the week through the one failed-week move: told once, artists asked once.
        expect(
            emitted.mock.calls.filter(
                ([event]) =>
                    event.type === "discover:complete" &&
                    event.payload?.batchId === res.body.batchId &&
                    event.payload?.status === "failed"
            )
        ).toHaveLength(1);
        expect(artistPass).toHaveBeenCalledTimes(1);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("Background processing crashed"), expect.any(Error));
    });

    it("answers 200 and marks the batch failed when the background work cannot read the batch's jobs", async () => {
        const logged = expectLog("error");
        await seed(ONE);
        mockCheckBatchCompletion.mockResolvedValue(undefined);
        // Only the background work's read of the new batch's jobs is refused; the route's own reads run for real.
        const realFindMany: any = prisma.downloadJob.findMany.bind(prisma.downloadJob);
        const refusal = jest.spyOn(prisma.downloadJob, "findMany").mockImplementation(((args?: any) =>
            args?.where?.discoveryBatchId ? Promise.reject(new Error("jobs unreadable")) : realFindMany(args)) as any);
        try {
            const res = await retry();
            expect(res.body).toMatchObject({ success: true, queued: 1 });

            await waitFor(async () => (await batchRow(res.body.batchId)).status === "failed", "background failure marks batch failed");

            expect((await batchRow(res.body.batchId)).errorMessage).toBe("Retry processing crashed");
            expect(logged).toHaveBeenCalledWith(expect.stringContaining("Background processing crashed"), expect.any(Error));
            // The failure came after the reply, so it is the background work's to report: the route sends nothing more.
            expect(logged).not.toHaveBeenCalledWith("Retry unavailable albums error:", expect.anything());
            expect(mockAcquireAlbum).not.toHaveBeenCalled();
        } finally {
            refusal.mockRestore();
        }
    });

    it("fails the album's download job through the download-job module when acquiring it throws", async () => {
        const errorLog = expectLog("error");
        await seed(ONE);
        mockAcquireAlbum.mockRejectedValue(new Error("lidarr exploded"));
        mockCheckBatchCompletion.mockResolvedValue(undefined);

        const res = await retry();
        await waitFor(handedOff, "checkBatchCompletion invoked");

        const [job] = await prisma.downloadJob.findMany({ where: { discoveryBatchId: res.body.batchId } });
        expect(job).toMatchObject({ status: "failed", error: UNEXPECTED_FAILURE });
        expect(job.metadata).toMatchObject({ statusText: UNEXPECTED_FAILURE, failedAt: expect.any(String), retryOfUnavailable: true });
        expect(job.completedAt).toBeInstanceOf(Date);
        // The module told the batch, and so did the route's own handoff.
        expect(mockCheckBatchCompletion).toHaveBeenCalledWith(res.body.batchId);
        expect(errorLog).toHaveBeenCalled();
    });

    it("makes a week no generation queued before generations had ids takes as its own", async () => {
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockResolvedValue(undefined);
        const queuedAt = Date.now() - 60_000;
        // Last week's, made before the generation was queued.
        await prisma.discoveryBatch.updateMany({ where: { userId: listener }, data: { createdAt: new Date(queuedAt - 1) } });

        await retry();

        expect(await weekMadeBy({ userId: listener, queuedAt })).toBeNull();
    });

    it("never sets the batch completed itself, since checkBatchCompletion owns that", async () => {
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockResolvedValue(undefined);

        const res = await retry();

        await waitFor(handedOff, "checkBatchCompletion invoked");
        await sleep(50);

        const batch = await batchRow(res.body.batchId);
        expect(batch.status).toBe("downloading");
        expect(batch.completedAt).toBeNull();
    });

    it("never enqueues a scan with the discover-retry-unavailable source", async () => {
        // The scan processor only builds the playlist for the discover-weekly-completion source,
        // which checkBatchCompletion queues itself.
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockResolvedValue(undefined);

        await retry();

        await waitFor(handedOff, "checkBatchCompletion invoked");

        const retrySourceScans = (scanQueue.add as jest.Mock).mock.calls.filter(
            (c) => c[1]?.source === "discover-retry-unavailable",
        );
        expect(retrySourceScans).toHaveLength(0);
    });

    it("still hands off to checkBatchCompletion when one album fails to acquire", async () => {
        // A failed acquire must not short-circuit into a self-completed batch.
        await seed(TWO);
        mockAcquireAlbum.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
        mockCheckBatchCompletion.mockResolvedValue(undefined);

        const res = await retry();

        await waitFor(handedOff, "checkBatchCompletion invoked after partial failure");
        await sleep(50);

        expect(mockCheckBatchCompletion).toHaveBeenCalledWith(res.body.batchId);
        expect((await batchRow(res.body.batchId)).status).toBe("downloading");
    });

    it("queues a batch with a download job per album, clears the week's unavailable list, and hands the batch off after the acquisitions", async () => {
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockResolvedValue(undefined);

        const res = await retry();

        expect(res.body.success).toBe(true);
        expect(res.body.queued).toBe(1);

        const batch = await batchRow(res.body.batchId);
        expect(batch).toMatchObject({ userId: listener, targetSongCount: 1, totalAlbums: 1 });
        expect(batch.weekStart.getTime()).toBe(WEEK.getTime());

        const jobs = await prisma.downloadJob.findMany({ where: { discoveryBatchId: batch.id } });
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({ userId: listener, targetMbid: ONE[0][0], status: "pending" });
        expect(jobs[0].metadata).toMatchObject({ downloadType: "discovery", albumMbid: ONE[0][0], retryOfUnavailable: true });
        expect(await prisma.unavailableAlbum.count({ where: { userId: listener } })).toBe(0);

        await waitFor(handedOff, "checkBatchCompletion invoked on happy path");

        expect(mockCheckBatchCompletion).toHaveBeenCalledWith(batch.id);
        expect(mockAcquireAlbum).toHaveBeenCalledTimes(1);
        expect(mockAcquireAlbum.mock.calls[0][1]).toMatchObject({ userId: listener, discoveryBatchId: batch.id, existingJobId: jobs[0].id });
    });

    it("writes the completed and failed tally to the batch before handing off", async () => {
        // One success and one failure: completedAlbums 1, failedAlbums 1.
        await seed(TWO);
        mockAcquireAlbum.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
        // checkBatchCompletion would read stale counts if the tally landed after it, so read them as it would.
        let tallyAtHandoff: { completedAlbums: number; failedAlbums: number } | undefined;
        mockCheckBatchCompletion.mockImplementation(async (batchId: string) => {
            const { completedAlbums, failedAlbums } = await batchRow(batchId);
            tallyAtHandoff = { completedAlbums, failedAlbums };
        });

        await retry();

        await waitFor(() => tallyAtHandoff !== undefined, "handoff recorded");

        expect(tallyAtHandoff).toEqual({ completedAlbums: 1, failedAlbums: 1 });
    });

    it("acquires the albums before handing the batch off", async () => {
        await seed(ONE);
        const order: string[] = [];
        mockAcquireAlbum.mockImplementation(async () => {
            order.push("acquire");
            return { success: true };
        });
        mockCheckBatchCompletion.mockImplementation(async () => {
            order.push("handoff");
        });

        await retry();

        await waitFor(() => order.includes("handoff"), "handoff after acquire");

        expect(order).toEqual(["acquire", "handoff"]);
    });

    it("still hands off, and logs both, when neither count write can be saved", async () => {
        const warned = expectLog("warn");
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockResolvedValue(undefined);

        // The tally is progress only: checkBatchCompletion writes the week's real counts, so a lost one fails nothing.
        const refusal = jest
            .spyOn(prisma.discoveryBatch, "updateMany")
            .mockRejectedValueOnce(new Error("count persist exploded"))
            .mockRejectedValueOnce(new Error("count persist exploded"));
        try {
            const res = await retry();
            await waitFor(handedOff, "checkBatchCompletion invoked");

            expect((await batchRow(res.body.batchId)).status).toBe("downloading");
            expect(warned).toHaveBeenCalledTimes(2);
        } finally {
            refusal.mockRestore();
        }
    });

    it("aborts the album being acquired when the week is cancelled mid-acquisition, and starts no later one", async () => {
        await seed(TWO);
        mockCheckBatchCompletion.mockResolvedValue(undefined);
        const contexts: Array<{ signal?: AbortSignal; stillOpen?: () => Promise<boolean> }> = [];
        mockAcquireAlbum.mockImplementation(async (_album: unknown, context: (typeof contexts)[number]) => {
            contexts.push(context);
            // The first album is in flight until its signal aborts, as an acquisition under way would be.
            if (contexts.length === 1 && context.signal) {
                await new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }));
            }
            return { success: false, stopped: true, error: "week ended" };
        });

        const res = await retry();
        await waitFor(() => contexts.length > 0, "first album in flight");
        await prisma.discoveryBatch.updateMany({
            where: { id: res.body.batchId },
            data: { status: "failed", completedAt: new Date(), errorMessage: "Cancelled by user" },
        });
        await waitFor(handedOff, "checkBatchCompletion invoked", 8_000);

        // The watch aborted the album's signal once the week ended; the next album is handed that same signal and an
        // open check. The stubbed acquireAlbum, not this route, is what honours them.
        expect(contexts).toHaveLength(2);
        expect(contexts[0].signal?.aborted).toBe(true);
        expect(contexts[1].signal).toBe(contexts[0].signal);
        expect(contexts[1].stillOpen).toEqual(expect.any(Function));
    }, 20_000);

    it("leaves the counts of a week the completion check moved on to scanning", async () => {
        await seed(TWO);
        mockCheckBatchCompletion.mockResolvedValue(undefined);
        mockAcquireAlbum
            .mockResolvedValueOnce({ success: true })
            .mockImplementationOnce(async () => {
                // The check has written the week's real counts and moved it to scanning.
                await prisma.discoveryBatch.updateMany({
                    where: { userId: listener, status: "downloading" },
                    data: { status: "scanning", completedAlbums: 2, failedAlbums: 0 },
                });
                return { success: true };
            });

        const res = await retry();
        await waitFor(handedOff, "checkBatchCompletion invoked");

        expect(await batchRow(res.body.batchId)).toMatchObject({ status: "scanning", completedAlbums: 2, failedAlbums: 0 });
    });

    it("leaves the counts of a week that ended mid-loop as it ended with them", async () => {
        await seed(TWO);
        mockCheckBatchCompletion.mockResolvedValue(undefined);
        let batchId = "";
        mockAcquireAlbum
            .mockResolvedValueOnce({ success: true })
            .mockImplementationOnce(async () => {
                // A cancel, the timeout or the failed-week move ends the week while the loop is on its second album.
                await prisma.discoveryBatch.updateMany({
                    where: { userId: listener, status: "downloading" },
                    data: { status: "failed", completedAt: new Date(), errorMessage: "Cancelled by user" },
                });
                return { success: true };
            });

        const res = await retry();
        batchId = res.body.batchId;
        await waitFor(handedOff, "checkBatchCompletion invoked");

        // The first album's count landed while the week ran; the second's, and the tally after the loop, did not.
        expect(await batchRow(batchId)).toMatchObject({
            status: "failed", errorMessage: "Cancelled by user", completedAlbums: 1, failedAlbums: 0,
        });
    });

    it("logs a count write it could not make, with the batch id, and carries on", async () => {
        const warned = expectLog("warn");
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockResolvedValue(undefined);
        const refusal = jest.spyOn(prisma.discoveryBatch, "updateMany").mockRejectedValueOnce(new Error("count persist exploded"));
        try {
            const res = await retry();
            await waitFor(handedOff, "checkBatchCompletion invoked");

            expect(warned).toHaveBeenCalledWith(expect.stringContaining(res.body.batchId), expect.any(Error));
        } finally {
            refusal.mockRestore();
        }
    });

    it("logs at error, with the batch id, a failed-week move that throws after a crash", async () => {
        const logged = expectLog("error");
        await seed(ONE);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockRejectedValue(new Error("reconcile exploded"));
        jest.spyOn(discoverWeeklyService, "failBatch").mockRejectedValue(new Error("ending exploded"));

        const res = await retry();
        await waitFor(
            () => logged.mock.calls.some(([line]) => String(line).includes("Could not end")),
            "the failed ending is logged"
        );

        expect(logged).toHaveBeenCalledWith(
            expect.stringContaining(res.body.batchId),
            expect.objectContaining({ message: "ending exploded" })
        );
        // The ending never ran, so the week stays downloading: the log is the only trace of it. The log is also the
        // background work's last act, so the afterEach has nothing further to wait for.
        expect((await batchRow(res.body.batchId)).status).toBe("downloading");
        started = undefined;
    });

    it("hands the batch off once, not once per album", async () => {
        await seed(TWO);
        mockAcquireAlbum.mockResolvedValue({ success: true });
        mockCheckBatchCompletion.mockResolvedValue(undefined);

        const res = await retry();

        await waitFor(handedOff, "checkBatchCompletion invoked");
        await waitFor(() => mockAcquireAlbum.mock.calls.length === 2, "both albums acquired");
        // Give an extra handoff a chance to fire before asserting there was one.
        await sleep(50);

        expect(mockCheckBatchCompletion).toHaveBeenCalledTimes(1);
        expect(mockCheckBatchCompletion).toHaveBeenCalledWith(res.body.batchId);
    });

    it("does not queue again an album a download is already working on", async () => {
        await seed(ONE);
        await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} Aphex Twin - ${MARK} Drukqs`, type: "album", status: "processing", targetMbid: ONE[0][0] },
        });

        const res = await request(app).post("/discover/retry-unavailable");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, queued: 0, message: "The unavailable albums are already downloading" });
        // Only the seeded completed batch; no retry batch was made, and the album stays listed.
        expect(await prisma.discoveryBatch.count({ where: { userId: listener } })).toBe(1);
        expect(await prisma.unavailableAlbum.count({ where: { userId: listener } })).toBe(1);
        expect(mockAcquireAlbum).not.toHaveBeenCalled();
    });
});

describe("POST /discover/retry-unavailable -- under the generate lock", () => {
    const weeks = () => prisma.discoveryBatch.count({ where: { userId: listener } });

    it("answers 409 and makes no week while a cancel or generate holds the lock", async () => {
        await seed(ONE);
        const taken = await distributedLock.acquire(generateLockKey(listener), 30_000);
        if (taken.outcome !== "acquired") throw new Error("lock not taken");
        try {
            const res = await request(app).post("/discover/retry-unavailable");

            expect(res.status).toBe(409);
            expect(res.body.code).toBe("LOCK_CONFLICT");
            expect(await weeks()).toBe(1);
            expect(mockAcquireAlbum).not.toHaveBeenCalled();
        } finally {
            await taken.lease.release();
        }
    });

    it("answers 503 and makes no week when the lock cannot be taken", async () => {
        await seed(ONE);
        jest.spyOn(distributedLock, "withLock").mockRejectedValueOnce(new LockUnavailableError("redis down"));

        const res = await request(app).post("/discover/retry-unavailable");

        expect(res.status).toBe(503);
        expect(res.body.code).toBe("LOCK_UNAVAILABLE");
        expect(await weeks()).toBe(1);
    });
});
