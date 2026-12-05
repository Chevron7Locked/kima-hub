/**
 * The one failed-week ending. Every way a Discover week fails goes through `failBatch`: it writes `failed` with the
 * reason and `completedAt` only while the week is still running, and only then tells the owner with
 * `discover:complete` and asks Lidarr to remove the artists nothing keeps. A week another writer ended keeps its
 * ending, its message and its artists, and hears nothing -- and an ending that lands before the week's own check
 * claims its scan step stops that check: no scan, no scanning progress. Real database; Lidarr's artist pass is stood
 * in for.
 */
import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { eventBus } from "../eventBus";
import * as discoverArtistCleanup from "../discovery/discoverArtistCleanup";
import { discoverWeeklyService } from "../discoverWeekly";
import { staleJobCleanupService } from "../staleJobCleanup";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import { simpleDownloadManager } from "../simpleDownloadManager";

jest.setTimeout(60_000);

const USER = "zz-failed-week-user";
const MINUTES = 60 * 1000;
const HOURS = 60 * MINUTES;
let weekNumber = 0;

let removals: jest.SpyInstance;
let emitSpy: jest.SpyInstance;
let ownWeeks: (args: { where?: object }) => Promise<unknown>;
let readWeeks: jest.SpyInstance;

const row = (id: string) => prisma.discoveryBatch.findUniqueOrThrow({ where: { id } });

/** A week of its own week start, in `status`, made `ageMs` ago and, for a scanning one, scanning for `scanAgeMs`. */
const week = (status: string, ageMs = 0, scanAgeMs?: number) =>
    prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date(Date.UTC(2026, 8, weekNumber++)), targetSongCount: 2, totalAlbums: 2,
            status, createdAt: new Date(Date.now() - ageMs),
            scanStartedAt: scanAgeMs === undefined ? null : new Date(Date.now() - scanAgeMs),
        },
    });

/** A download of the week, running unless `status` says otherwise. */
const download = (batchId: string, title: string, status = "pending") =>
    prisma.downloadJob.create({
        data: {
            userId: USER, discoveryBatchId: batchId, type: "album", status, subject: `Brad Sucks - ${title}`,
            targetMbid: `zz-${title}`, metadata: { artistName: "Brad Sucks", albumTitle: title },
        },
    });

const jobRow = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });

const failedEndings = () =>
    emitSpy.mock.calls
        .filter(
            ([event]) =>
                event.type === "discover:complete" && event.payload.status === "failed" && event.userId === USER
        )
        .map(([event]) => [event.userId, event.payload.batchId]);

beforeAll(async () => {
    connectJobOwners();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    removals = jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists")
        .mockResolvedValue({ removed: 1, kept: 0, failed: [] });
    emitSpy = jest.spyOn(eventBus, "emit");
    // Both sweeps here read every user's running weeks, and the suite database can hold weeks left by other files:
    // only this user's are read, so no other file's week is ended and no ending is counted that this file did not make.
    const findMany = prisma.discoveryBatch.findMany.bind(prisma.discoveryBatch);
    ownWeeks = (args) => findMany({ ...args, where: { ...args?.where, userId: USER } } as never);
    readWeeks = jest.spyOn(prisma.discoveryBatch, "findMany").mockImplementation(ownWeeks as never);
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    // The jobs go first: a week's delete leaves its jobs weekless, and two running ones of an album then collide.
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    jest.restoreAllMocks();
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("fails a running week, tells its owner once, and asks Lidarr to remove what nothing keeps", async () => {
    const batch = await week("downloading");

    expect(await discoverWeeklyService.failBatch(batch.id, "Cancelled by user")).toBe(true);

    expect(await row(batch.id)).toMatchObject({
        status: "failed", errorMessage: "Cancelled by user", completedAt: expect.any(Date),
    });
    expect(failedEndings()).toEqual([[USER, batch.id]]);
    expect(removals).toHaveBeenCalledTimes(1);
});

it("leaves a week another writer already failed: no event, no removal, its own message kept", async () => {
    const batch = await week("downloading");
    await prisma.discoveryBatch.update({
        where: { id: batch.id },
        data: { status: "failed", errorMessage: "All downloads failed", completedAt: new Date() },
    });

    expect(await discoverWeeklyService.failBatch(batch.id, "Cancelled by user")).toBe(false);

    expect(await row(batch.id)).toMatchObject({ status: "failed", errorMessage: "All downloads failed" });
    expect(failedEndings()).toEqual([]);
    expect(removals).not.toHaveBeenCalled();
});

it("leaves a week another writer completed as it is, however the week started", async () => {
    const batch = await week("scanning");
    await prisma.discoveryBatch.update({
        where: { id: batch.id },
        data: { status: "completed", finalSongCount: 25, completedAt: new Date() },
    });

    expect(await discoverWeeklyService.failBatch(batch.id, "Batch timed out after 2 hours")).toBe(false);

    expect(await row(batch.id)).toMatchObject({ status: "completed", finalSongCount: 25, errorMessage: null });
    expect(failedEndings()).toEqual([]);
    expect(removals).not.toHaveBeenCalled();
});

describe("the week's running downloads", () => {
    it("stops the downloads still running in the week it took, with its reason", async () => {
        const batch = await week("downloading");
        const running = await download(batch.id, "Running");

        expect(await discoverWeeklyService.failBatch(batch.id, "Cancelled by user")).toBe(true);
        await downloadJobs.whenIdle();

        expect(await jobRow(running.id)).toMatchObject({
            status: "failed", error: "Cancelled by user", metadata: { cancelled: true },
        });
    });

    it("stops nothing in a week another ending already took: that ending owns its downloads", async () => {
        const batch = await week("downloading");
        const running = await download(batch.id, "Running", "processing");
        await prisma.discoveryBatch.update({
            where: { id: batch.id },
            data: { status: "failed", errorMessage: "All downloads failed", completedAt: new Date() },
        });
        const stop = jest.spyOn(simpleDownloadManager, "stopAtLidarr");

        expect(await discoverWeeklyService.failBatch(batch.id, "Cancelled by user")).toBe(false);

        expect(stop).not.toHaveBeenCalled();
        expect(await jobRow(running.id)).toMatchObject({ status: "processing", error: null });
    });

    it("leaves a download already owing a stop with that debt, not relabelled to the week's reason", async () => {
        const batch = await week("downloading");
        const owing = await download(batch.id, "Owing", "processing");
        await downloadJobs.markStopOwed([owing.id], { reason: "Removed", remove: true });

        expect(await discoverWeeklyService.failBatch(batch.id, "Cancelled by user")).toBe(true);
        await downloadJobs.whenIdle();

        expect(await jobRow(owing.id)).toMatchObject({
            status: "processing", metadata: { stopOwed: { reason: "Removed", remove: true } },
        });
    });

    it("stops the downloads before it asks Lidarr to remove the week's artists", async () => {
        const batch = await week("downloading");
        await download(batch.id, "Running");
        const stop = jest.spyOn(simpleDownloadManager, "stopAtLidarr");

        await discoverWeeklyService.failBatch(batch.id, "Cancelled by user");
        await downloadJobs.whenIdle();

        expect(stop).toHaveBeenCalledTimes(1);
        expect(removals).toHaveBeenCalledTimes(1);
        expect(stop.mock.invocationCallOrder[0]).toBeLessThan(removals.mock.invocationCallOrder[0]);
    });

    it("still ends the week and tells its owner when the stop throws, but removes no artist", async () => {
        const batch = await week("downloading");
        await download(batch.id, "Running");
        jest.spyOn(simpleDownloadManager, "stopAtLidarr").mockRejectedValueOnce(new Error("db down"));

        expect(await discoverWeeklyService.failBatch(batch.id, "Cancelled by user")).toBe(true);

        expect(await row(batch.id)).toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
        expect(failedEndings()).toEqual([[USER, batch.id]]);
        expect(removals).not.toHaveBeenCalled();
    });
});

describe("the stuck-week sweep", () => {
    it("stops a download that joined the week after the 2 h timeout failed its downloads", async () => {
        const batch = await week("downloading", 3 * HOURS);
        await download(batch.id, "Old", "processing");
        // A tray retry commits its replacement between the timeout's download fail and its week ending.
        const realFail = downloadJobs.failAndStop;
        let late: { id: string } | undefined;
        jest.spyOn(downloadJobs, "failAndStop").mockImplementation(async (jobs, error, owed) => {
            const settled = await realFail(jobs, error, owed);
            if (!late) late = await download(batch.id, "Late");
            return settled;
        });

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);
        await downloadJobs.whenIdle();

        expect(await row(batch.id)).toMatchObject({ status: "failed", errorMessage: "Batch timed out after 2 hours" });
        expect(await jobRow(late!.id)).toMatchObject({ status: "failed", error: "Batch timed out after 2 hours" });
        expect(await prisma.downloadJob.count({
            where: { discoveryBatchId: batch.id, status: { in: downloadJobs.ACTIVE_STATUSES } },
        })).toBe(0);
    });

    it("removes a download the person removed after the 2 h timeout read the week's downloads", async () => {
        const batch = await week("downloading", 3 * HOURS);
        const removed = await download(batch.id, "Removed", "processing");
        // The person's remove, refused by Lidarr, lands between the timeout's read and its fail.
        const realRead = downloadJobs.findActiveInWeeks;
        jest.spyOn(downloadJobs, "findActiveInWeeks").mockImplementationOnce(async (batchIds) => {
            const read = await realRead(batchIds);
            await downloadJobs.markStopOwed([removed.id], { reason: "Removed", remove: true });
            return read;
        });

        await discoverWeeklyService.checkStuckBatches();
        await downloadJobs.whenIdle();

        expect(await row(batch.id)).toMatchObject({ status: "failed" });
        expect(await prisma.downloadJob.count({ where: { id: removed.id } })).toBe(0);
    });

    it("runs the failed-week ending on a week past two hours", async () => {
        const batch = await week("downloading", 3 * HOURS);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);

        expect(await row(batch.id)).toMatchObject({
            status: "failed", errorMessage: "Batch timed out after 2 hours", completedAt: expect.any(Date),
        });
        expect(failedEndings()).toEqual([[USER, batch.id]]);
        expect(removals).toHaveBeenCalledTimes(1);
    });

    it("runs the failed-week ending on a week whose scan ran past 30 minutes", async () => {
        const batch = await week("scanning", 40 * MINUTES, 31 * MINUTES);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(1);

        expect(await row(batch.id)).toMatchObject({
            status: "failed", errorMessage: "Scan timed out after 30 minutes", completedAt: expect.any(Date),
        });
        expect(failedEndings()).toEqual([[USER, batch.id]]);
        expect(removals).toHaveBeenCalledTimes(1);
    });

    it("counts and ends nothing when the playlist build completed the week after the sweep read it", async () => {
        const batch = await week("scanning", 3 * HOURS, 2 * MINUTES);
        // The sweep reads every running week, then works through them; the build finishes this one in that window.
        readWeeks.mockImplementationOnce((async (args: { where?: object }) => {
            const read = await ownWeeks(args);
            await prisma.discoveryBatch.update({
                where: { id: batch.id },
                data: { status: "completed", finalSongCount: 25, completedAt: new Date() },
            });
            return read;
        }) as never);

        expect(await discoverWeeklyService.checkStuckBatches()).toBe(0);

        expect(await row(batch.id)).toMatchObject({ status: "completed", finalSongCount: 25 });
        expect(failedEndings()).toEqual([]);
        expect(removals).not.toHaveBeenCalled();
    });
});

describe("the admin's stale cleanup", () => {
    it("runs the failed-week ending on a stale week, which it still lists as handled", async () => {
        const stale = await week("downloading", 2 * HOURS + MINUTES);
        await prisma.downloadJob.create({
            data: {
                userId: USER, discoveryBatchId: stale.id, type: "album", status: "processing",
                subject: "Brad Sucks - A Record", createdAt: new Date(Date.now() - 90 * MINUTES),
                metadata: { artistName: "Brad Sucks", albumTitle: "A Record" },
            },
        });

        const result = await staleJobCleanupService.cleanupAll();
        await downloadJobs.whenIdle();

        expect(result.discoveryBatches.ids).toContain(stale.id);
        expect(await row(stale.id)).toMatchObject({ status: "failed", completedAt: expect.any(Date) });
        expect(failedEndings()).toEqual([[USER, stale.id]]);
        expect(removals).toHaveBeenCalled();
    });
});

describe("the stale cleanup's idle-checked ending", () => {
    const REASONS = { week: "Cleaned up as stale by user request", downloads: "Parent batch cleaned up as stale" };

    it("takes nothing when a download in the week started inside the idle time", async () => {
        const batch = await week("downloading", 2 * HOURS);
        const fresh = await download(batch.id, "Fresh", "processing");
        await prisma.downloadJob.update({ where: { id: fresh.id }, data: { startedAt: new Date(Date.now() - MINUTES) } });
        const stop = jest.spyOn(simpleDownloadManager, "stopAtLidarr");

        expect(await discoverWeeklyService.failIdleWeek(batch.id, HOURS, REASONS)).toBe(false);

        expect(await row(batch.id)).toMatchObject({ status: "downloading", errorMessage: null, completedAt: null });
        expect(await jobRow(fresh.id)).toMatchObject({ status: "processing", error: null });
        expect(stop).not.toHaveBeenCalled();
        expect(failedEndings()).toEqual([]);
    });

    it("takes nothing when the week's last download settled inside the idle time", async () => {
        const batch = await week("downloading", 2 * HOURS);
        const done = await download(batch.id, "Done", "completed");
        await prisma.downloadJob.update({
            where: { id: done.id },
            data: { createdAt: new Date(Date.now() - 90 * MINUTES), completedAt: new Date(Date.now() - MINUTES) },
        });

        expect(await discoverWeeklyService.failIdleWeek(batch.id, HOURS, REASONS)).toBe(false);

        expect(await row(batch.id)).toMatchObject({ status: "downloading", errorMessage: null });
        expect(failedEndings()).toEqual([]);
    });

    it("takes nothing when the week's scan started inside the idle time", async () => {
        const batch = await week("scanning", 2 * HOURS, 5 * MINUTES);

        expect(await discoverWeeklyService.failIdleWeek(batch.id, HOURS, REASONS)).toBe(false);

        expect(await row(batch.id)).toMatchObject({ status: "scanning", errorMessage: null });
        expect(failedEndings()).toEqual([]);
    });

    it("fails an idle week with its reason, then stops its downloads with theirs", async () => {
        const batch = await week("downloading", 2 * HOURS);
        const idle = await download(batch.id, "Idle");
        await prisma.downloadJob.update({ where: { id: idle.id }, data: { createdAt: new Date(Date.now() - 90 * MINUTES) } });

        expect(await discoverWeeklyService.failIdleWeek(batch.id, HOURS, REASONS)).toBe(true);
        await downloadJobs.whenIdle();

        expect(await row(batch.id)).toMatchObject({
            status: "failed", errorMessage: REASONS.week, completedAt: expect.any(Date),
        });
        expect(await jobRow(idle.id)).toMatchObject({ status: "failed", error: REASONS.downloads });
        expect(failedEndings()).toEqual([[USER, batch.id]]);
        expect(removals).toHaveBeenCalledTimes(1);
    });

    it("takes nothing from a week another writer ended, which keeps its ending", async () => {
        const batch = await week("downloading", 2 * HOURS);
        await prisma.discoveryBatch.update({
            where: { id: batch.id },
            data: { status: "failed", errorMessage: "All downloads failed", completedAt: new Date() },
        });

        expect(await discoverWeeklyService.failIdleWeek(batch.id, HOURS, REASONS)).toBe(false);

        expect(await row(batch.id)).toMatchObject({ status: "failed", errorMessage: "All downloads failed" });
        expect(failedEndings()).toEqual([]);
    });
});

describe("the build's no-tracks exit", () => {
    it("runs the failed-week ending when the scan left no songs at all", async () => {
        const batch = await week("scanning");

        await discoverWeeklyService.buildFinalPlaylist(batch.id);

        expect(await row(batch.id)).toMatchObject({
            status: "failed", errorMessage: "No tracks found after scan", completedAt: expect.any(Date),
        });
        expect(failedEndings()).toEqual([[USER, batch.id]]);
        expect(removals).toHaveBeenCalledTimes(1);
    });
});

describe("the check after another ending took the week", () => {
    let scanSpy: jest.SpyInstance;

    beforeEach(async () => {
        const scanRequest = await import("../../workers/scanRequest");
        scanSpy = jest.spyOn(scanRequest, "requestScan");
    });

    it("asks for no scan and emits no scanning progress for a week the cancel ended just after the check's move", async () => {
        const batch = await week("downloading");
        await prisma.downloadJob.create({
            data: {
                userId: USER, discoveryBatchId: batch.id, type: "album", status: "completed",
                subject: "Brad Sucks - A Record", targetMbid: "zz-record",
                metadata: { artistName: "Brad Sucks", albumTitle: "A Record" },
            },
        });

        // The move commits -- the week is scanning -- and the cancel ends it there, before the scan step. The seam is
        // the commit itself: hooked any earlier, `failBatch` would wait on the row lock this transaction holds.
        const realMove = prisma.$transaction.bind(prisma);
        let ended = false;
        jest.spyOn(prisma, "$transaction").mockImplementation((async (arg: any, options?: any) => {
            const moved = await (realMove as any)(arg, options);
            if (!ended && (await row(batch.id)).status === "scanning") {
                ended = true;
                await discoverWeeklyService.failBatch(batch.id, "Cancelled by user");
            }
            return moved;
        }) as never);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect(await row(batch.id)).toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
        expect(failedEndings()).toEqual([[USER, batch.id]]);
        expect(scanSpy).not.toHaveBeenCalled();
        expect(
            emitSpy.mock.calls.filter(
                ([event]) => event.type === "discover:progress" && event.payload?.status === "scanning"
            )
        ).toEqual([]);
    });
});

describe("the check's downloading progress", () => {
    const progressOf = (batchId: string) =>
        emitSpy.mock.calls
            .filter(([event]) => event.type === "discover:progress" && event.payload?.batchId === batchId)
            .map(([event]) => event.payload.status);

    it("is not sent after the week's scanning progress when another check moved it on meanwhile", async () => {
        const scanRequest = await import("../../workers/scanRequest");
        jest.spyOn(scanRequest, "requestScan").mockResolvedValue(undefined as never);
        const batch = await week("downloading");
        const last = await download(batch.id, "Last");

        // The first check reads the week with its last download running; before it says so, that download finishes
        // and a second check moves the week to scanning.
        const realRead = prisma.discoveryBatch.findUnique.bind(prisma.discoveryBatch);
        let movedOn = false;
        jest.spyOn(prisma.discoveryBatch, "findUnique").mockImplementation((async (args: any) => {
            const read = await (realRead as any)(args);
            if (!movedOn && args?.include?.jobs) {
                movedOn = true;
                await prisma.downloadJob.update({ where: { id: last.id }, data: { status: "completed" } });
                await discoverWeeklyService.checkBatchCompletion(batch.id);
            }
            return read;
        }) as never);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        expect((await row(batch.id)).status).toBe("scanning");
        expect(progressOf(batch.id)).toEqual(["downloading", "scanning"]);
    });

    it("never counts fewer finished downloads than a check that sent its progress before", async () => {
        const batch = await week("downloading");
        const first = await download(batch.id, "First");
        await download(batch.id, "Second");

        // The first check reads both downloads running; before it says so, one finishes and a second check says so.
        const realRead = prisma.discoveryBatch.findUnique.bind(prisma.discoveryBatch);
        let finished = false;
        jest.spyOn(prisma.discoveryBatch, "findUnique").mockImplementation((async (args: any) => {
            const read = await (realRead as any)(args);
            if (!finished && args?.include?.jobs) {
                finished = true;
                await prisma.downloadJob.update({ where: { id: first.id }, data: { status: "completed" } });
                await discoverWeeklyService.checkBatchCompletion(batch.id);
            }
            return read;
        }) as never);

        await discoverWeeklyService.checkBatchCompletion(batch.id);

        const completedSent = emitSpy.mock.calls
            .filter(([event]) => event.type === "discover:progress" && event.payload?.batchId === batch.id)
            .map(([event]) => event.payload.completed);
        expect(completedSent).toEqual([1, 1]);
    });
});
