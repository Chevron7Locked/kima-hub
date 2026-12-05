/**
 * The cleanup cron deletes each finished kind past its own retention period.
 * Real database; rows just either side of each period are seeded, and what is left is checked.
 */

import { runDataCleanup } from "../dataCleanup";
import * as downloadJobs from "../../services/downloads/jobs";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";

const P = "zz-dataCleanup-";
const USER = `${P}user`;

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

async function wipe() {
    await prisma.user.deleteMany({ where: { id: USER } }); // its jobs and batches go too
    await prisma.webhookEvent.deleteMany({ where: { eventId: { startsWith: P } } });
}

const job = (n: string, status: string, completedDaysAgo: number | null) =>
    prisma.downloadJob.create({
        data: {
            id: `${P}job-${n}`, userId: USER, subject: n, type: "album", status,
            completedAt: completedDaysAgo === null ? null : daysAgo(completedDaysAgo),
        },
    });

const webhook = (n: string, processed: boolean, createdDaysAgo: number) =>
    prisma.webhookEvent.create({
        data: {
            eventId: `${P}event-${n}`, source: "lidarr", eventType: "Grab", payload: {},
            processed, createdAt: daysAgo(createdDaysAgo),
        },
    });

const batch = (n: string, status: string, completedDaysAgo: number | null) =>
    prisma.discoveryBatch.create({
        data: {
            id: `${P}batch-${n}`, userId: USER, weekStart: new Date("2026-01-05T00:00:00Z"), targetSongCount: 10, status,
            completedAt: completedDaysAgo === null ? null : daysAgo(completedDaysAgo),
        },
    });

const jobsLeft = async () => (await prisma.downloadJob.findMany({ where: { userId: USER }, orderBy: { id: "asc" } })).map((j) => j.id.slice(P.length));
const eventsLeft = async () => (await prisma.webhookEvent.findMany({ where: { eventId: { startsWith: P } }, orderBy: { eventId: "asc" } })).map((e) => e.eventId.slice(P.length));
const batchesLeft = async () => (await prisma.discoveryBatch.findMany({ where: { userId: USER }, orderBy: { id: "asc" } })).map((b) => b.id.slice(P.length));

describe("Data Cleanup", () => {
    beforeAll(async () => {
        await wipe();
        await runDataCleanup(); // rows other files left past their period would skew the counts
    });
    afterAll(wipe);
    beforeEach(async () => {
        await wipe();
        await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x" } });
    });

    it("should clean up old download jobs", async () => {
        await job("old-done", "completed", 31);
        await job("old-failed", "failed", 31);
        await job("recent", "completed", 29);
        await job("old-pending", "pending", null);
        await job("old-processing", "processing", null);

        const result = await runDataCleanup();

        expect(result.downloadJobs).toBe(2);
        expect(result.total).toBe(2);
        expect(await jobsLeft()).toEqual(["job-old-pending", "job-old-processing", "job-recent"]);
    });

    it("keeps an old download that still owes its stop at Lidarr", async () => {
        await job("old-done", "completed", 31);
        await prisma.downloadJob.create({
            data: {
                id: `${P}job-old-owing`, userId: USER, subject: "owing", type: "album", status: "failed",
                completedAt: daysAgo(31), metadata: { stopOwed: { reason: "Removed", remove: true } },
            },
        });

        const result = await runDataCleanup();

        expect(result.downloadJobs).toBe(1);
        expect(await jobsLeft()).toEqual(["job-old-owing"]);
    });

    it("should clean up old webhook events", async () => {
        await webhook("old-done", true, 31);
        await webhook("recent", true, 29);
        await webhook("old-unprocessed", false, 31);

        const result = await runDataCleanup();

        expect(result.webhookEvents).toBe(1);
        expect(result.total).toBe(1);
        expect(await eventsLeft()).toEqual(["event-old-unprocessed", "event-recent"]);
    });

    it("should clean up old discovery batches", async () => {
        await batch("old-done", "completed", 61);
        await batch("recent", "completed", 59);
        await batch("old-failed", "failed", 61);

        const result = await runDataCleanup();

        expect(result.discoveryBatches).toBe(1);
        expect(result.total).toBe(1);
        expect(await batchesLeft()).toEqual(["batch-old-failed", "batch-recent"]);
    });

    describe("an old week whose downloads still hold their album", () => {
        const weekJob = (n: string, week: string, status: string, metadata: object = {}, settledDaysAgo = 61) =>
            prisma.downloadJob.create({
                data: {
                    id: `${P}job-${n}`, userId: USER, subject: n, type: "album", status,
                    discoveryBatchId: `${P}batch-${week}`, targetMbid: `${P}mbid-${n}`, metadata,
                    completedAt: status === "completed" || status === "failed" ? daysAgo(settledDaysAgo) : null,
                },
            });
        const held = async () => (await downloadJobs.findHoldingDiscoverAlbums())
            .map((h) => h.targetMbid).filter((m) => m?.startsWith(P)).map((m) => m!.slice(P.length)).sort();

        it("keeps a week with a download still owing its stop at Lidarr, and its album stays held", async () => {
            await batch("owing", "completed", 61);
            await weekJob("owing", "owing", "failed", { stopOwed: { reason: "Removed", remove: true } });

            const result = await runDataCleanup();

            expect(result.discoveryBatches).toBe(0);
            expect(await batchesLeft()).toEqual(["batch-owing"]);
            const row = await prisma.downloadJob.findUnique({ where: { id: `${P}job-owing` } });
            expect(row?.discoveryBatchId).toBe(`${P}batch-owing`);
            expect(await held()).toEqual(["mbid-owing"]);
        });

        it("keeps a week with a download still running", async () => {
            await batch("active", "completed", 61);
            await weekJob("active", "active", "processing");

            const result = await runDataCleanup();

            expect(result.discoveryBatches).toBe(0);
            expect(await batchesLeft()).toEqual(["batch-active"]);
            expect(await held()).toEqual(["mbid-active"]);
        });

        // A stop marks a row it read active once Lidarr answers, so a job settling in between keeps its week.
        it("keeps a week with a download that settled since the cut-off", async () => {
            await batch("late", "completed", 61);
            await weekJob("late", "late", "completed", {}, 0);

            const result = await runDataCleanup();

            expect(result.discoveryBatches).toBe(0);
            expect(await batchesLeft()).toEqual(["batch-late"]);
        });

        it("deletes old weeks whose downloads owe nothing, and leaves young and unfinished ones", async () => {
            await batch("idle", "completed", 61);
            await batch("settled", "completed", 62);
            await weekJob("settled", "settled", "completed"); // goes with the 30-day job delete, then its week goes
            await batch("young", "completed", 59);
            await weekJob("young", "young", "processing");
            await batch("failed", "failed", 61);

            const result = await runDataCleanup();

            expect(result.discoveryBatches).toBe(2);
            expect(await batchesLeft()).toEqual(["batch-failed", "batch-young"]);
        });
    });

    it("should clean up all types in one run", async () => {
        await job("a", "completed", 40);
        await job("b", "failed", 40);
        await webhook("a", true, 40);
        await webhook("b", true, 40);
        await webhook("c", true, 40);
        await batch("a", "completed", 90);

        const result = await runDataCleanup();

        expect(result.downloadJobs).toBe(2);
        expect(result.webhookEvents).toBe(3);
        expect(result.discoveryBatches).toBe(1);
        expect(result.total).toBe(6);
    });

    it("runs the later deletes when an earlier one fails, and logs which failed", async () => {
        await job("old-done", "completed", 31);
        await webhook("old-done", true, 31);
        await batch("old-done", "completed", 61);
        const deleteJobs = jest.spyOn(downloadJobs, "deleteSettledBefore").mockRejectedValueOnce(new Error("db down"));
        const logged = jest.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
            const result = await runDataCleanup();

            expect(deleteJobs).toHaveBeenCalledTimes(1);
            expect(deleteJobs.mock.calls[0][0]).toBeInstanceOf(Date);
            expect(result).toEqual({ downloadJobs: 0, webhookEvents: 1, discoveryBatches: 1, total: 2 });
            expect(await jobsLeft()).toEqual(["job-old-done"]);
            expect(await eventsLeft()).toEqual([]);
            expect(await batchesLeft()).toEqual([]);
            expect(logged).toHaveBeenCalledTimes(1);
            expect(logged).toHaveBeenCalledWith(expect.stringContaining("download jobs"), expect.any(Error));
        } finally {
            deleteJobs.mockRestore();
            logged.mockRestore();
        }
    });

    it("should use correct retention periods", async () => {
        // Just either side of each period: jobs and webhook events 30 days, discovery batches 60.
        await job("30-in", "completed", 29.9);
        await job("30-out", "completed", 30.1);
        await webhook("30-in", true, 29.9);
        await webhook("30-out", true, 30.1);
        await batch("60-in", "completed", 59.9);
        await batch("60-out", "completed", 60.1);

        await runDataCleanup();

        expect(await jobsLeft()).toEqual(["job-30-in"]);
        expect(await eventsLeft()).toEqual(["event-30-in"]);
        expect(await batchesLeft()).toEqual(["batch-60-in"]);
    });
});
