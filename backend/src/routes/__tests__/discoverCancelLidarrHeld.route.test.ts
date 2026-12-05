/**
 * DELETE /discover/batch while Lidarr will not let go of a download: that download stays open, owing the
 * stop, for the stuck-work check to finish once Lidarr lets go, and the week still fails. Real database
 * and router; Lidarr answers as it did in a recorded run, refusing when asked.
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
import { startOfWeek } from "date-fns";
import discoverRoutes from "../discover";
import { prisma } from "../../utils/db";
import { WEEK_STARTS_ON } from "../../lib/discoveryWeek";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { logger } from "../../utils/logger";
import * as downloadJobs from "../../services/downloads/jobs";
import { discoverWeeklyService } from "../../services/discoverWeekly";
import { queueCleaner } from "../../jobs/queueCleaner";
import { connectJobOwners } from "../../services/downloads/owners";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { mountAsServer } from "./helpers/serverMount";

const MARK = "zz-cancel-held";
let listener: string;

const { replay } = useLidarrCancelScenario();
// The download and album the recorded Lidarr run queued.
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;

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

let quiet: jest.SpyInstance[];
let check: jest.SpyInstance;

beforeAll(async () => {
    connectJobOwners();
    await cleanup();
});

afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
    // The router pulls in services/listenBrainz, which opens the shared Redis client at import.
    await closeClient(redisClient);
});

beforeEach(async () => {
    await cleanup();
    listener = (await prisma.user.create({ data: { username: `${MARK}-listener`, passwordHash: "x" } })).id;
    quiet = [
        jest.spyOn(logger, "warn").mockImplementation(() => undefined),
        jest.spyOn(logger, "error").mockImplementation(() => undefined),
    ];
    // The completion check runs in the background after a settle; it owns a week ending of its own.
    check = jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
});

afterEach(async () => {
    // Drain the settle listeners before the spies come off, so none reaches the real completion check.
    await downloadJobs.whenIdle();
    quiet.forEach((spy) => spy.mockRestore());
    check.mockRestore();
    await prisma.notification.deleteMany({ where: { userId: listener } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
});

const week = () =>
    prisma.discoveryBatch.create({
        data: { userId: listener, weekStart: THIS_WEEK, targetSongCount: 5, status: "downloading" },
    });

describe("DELETE /discover/batch with Lidarr holding a download", () => {
    it("leaves the held download open, owing the stop, and fails the week", async () => {
        const stuck = await week();
        const held = await prisma.downloadJob.create({
            data: {
                userId: listener, subject: `${MARK} held`, type: "album", status: "processing",
                targetMbid: `${MARK}-held`, discoveryBatchId: stuck.id,
                lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM,
            },
        });
        const other = await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} soulseek`, type: "album", status: "processing", targetMbid: `${MARK}-soulseek`, discoveryBatchId: stuck.id },
        });
        replay().refuse("DELETE", "/api/v1/queue/");

        const res = await request(app).delete("/discover/batch").expect(200);

        // The row Lidarr still holds is not counted as cancelled.
        expect(res.body.downloadJobsCancelled).toBe(1);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
            status: "processing",
            metadata: { stopOwed: { reason: "Cancelled by user", remove: false } },
        });
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
            status: "failed",
            error: "Cancelled by user",
        });
        const batch = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } });
        expect(batch).toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
    });

    it("keeps the person's earlier remove on a download already owing it, so it still leaves the list", async () => {
        const stuck = await week();
        const removed = await prisma.downloadJob.create({
            data: {
                userId: listener, subject: `${MARK} removed`, type: "album", status: "processing",
                targetMbid: `${MARK}-removed`, discoveryBatchId: stuck.id,
                lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM,
                metadata: { stopOwed: { reason: "Removed", remove: true } },
            },
        });
        replay().refuse("DELETE", "/api/v1/queue/");

        const res = await request(app).delete("/discover/batch").expect(200);

        expect(res.body.downloadJobsCancelled).toBe(0);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: removed.id } })).toMatchObject({
            status: "processing",
            metadata: { stopOwed: { reason: "Removed", remove: true } },
        });
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } }))
            .toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });

        replay().allow();
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();
        expect(await prisma.downloadJob.findUnique({ where: { id: removed.id } })).toBeNull();
    });

    it("leaves a download that joined the week after the cancel's stop open, owing the stop, if Lidarr holds it", async () => {
        const stuck = await week();
        // A tray retry's replacement, already at Lidarr, commits after the cancel stopped the week's downloads.
        const realStop = simpleDownloadManager.stopAtLidarr.bind(simpleDownloadManager);
        let late: { id: string } | undefined;
        const stop = jest.spyOn(simpleDownloadManager, "stopAtLidarr").mockImplementation(async (jobs, opts) => {
            const answer = await realStop(jobs, opts);
            late ??= await prisma.downloadJob.create({
                data: {
                    userId: listener, subject: `${MARK} late`, type: "album", status: "processing",
                    targetMbid: `${MARK}-late`, discoveryBatchId: stuck.id,
                    lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM,
                },
            });
            return answer;
        });
        replay().refuse("DELETE", "/api/v1/queue/");

        let stops = 0;
        try {
            await request(app).delete("/discover/batch").expect(200);
        } finally {
            await downloadJobs.whenIdle();
            stops = stop.mock.calls.length;
            stop.mockRestore();
        }

        // The cancel's own stop, then the week ending's.
        expect(stops).toBe(2);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: late!.id } })).toMatchObject({
            status: "processing",
            metadata: { stopOwed: { reason: "Cancelled by user", remove: false } },
        });
        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: stuck.id } }))
            .toMatchObject({ status: "failed", errorMessage: "Cancelled by user" });
    });

    it("cancels the held download on the next stuck-work run, once Lidarr lets go", async () => {
        const stuck = await week();
        const held = await prisma.downloadJob.create({
            data: {
                userId: listener, subject: `${MARK} held`, type: "album", status: "processing",
                targetMbid: `${MARK}-held`, discoveryBatchId: stuck.id,
                lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM,
            },
        });
        replay().refuse("DELETE", "/api/v1/queue/");
        await request(app).delete("/discover/batch").expect(200);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
            status: "processing",
            metadata: { stopOwed: { reason: "Cancelled by user", remove: false } },
        });

        replay().allow();
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });
});
