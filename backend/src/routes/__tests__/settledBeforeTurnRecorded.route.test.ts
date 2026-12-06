/**
 * A download whose job settles while it waits for its turn in the album queue is never started: the retried
 * unavailable week cancelled while its loop runs, a week album's tray-retry replacement whose week ends, and a release
 * download the person removes or cancels. Nothing reaches Lidarr or MusicBrainz, the job keeps the reason it settled
 * with, the retried week does not count it as failed and a release download logs no error. Real database, Redis,
 * routers and acquisition, with Lidarr as the only source; Lidarr answers as it did in a recorded run, and MusicBrainz
 * and the week's artist pass are stood in for. Lidarr is spared even without `stillOpen` (the attempt record refuses a
 * settled job); what `stillOpen` adds is no MusicBrainz lookup, no failed count and no error log, and those go red.
 */
jest.mock("../../middleware/auth", () => ({
    ...jest.requireActual("../../middleware/auth"),
    requireAuth: (_req: any, _res: any, next: any) => next(),
    requireAuthOrToken: (_req: any, _res: any, next: any) => next(),
    requireAdmin: (_req: any, _res: any, next: any) => next(),
    requireAcquirePermission: require("../../__tests__/helpers/acquireGateOff").acquireGateOff,
}));
jest.mock("../../workers/queues", () => require("./helpers/discoverMocks").discoverQueuesMock());

import express from "express";
import request from "supertest";
import { addWeeks, startOfWeek } from "date-fns";
import { prisma } from "../../utils/db";
import { WEEK_STARTS_ON } from "../../lib/discoveryWeek";
import discoverRoutes from "../discover";
import notificationRoutes from "../notifications";
import releasesRoutes from "../releases";
import { acquisitionService } from "../../services/acquisitionService";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { discoverWeeklyService } from "../../services/discoverWeekly";
import { soulseekService } from "../../services/soulseek";
import { musicBrainzService } from "../../services/musicbrainz";
import { answered } from "../../utils/outcome";
import * as discoverArtistCleanup from "../../services/discovery/discoverArtistCleanup";
import * as downloadJobs from "../../services/downloads/jobs";
import { connectJobOwners } from "../../services/downloads/owners";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { useMidWeekClock } from "./helpers/midWeekClock";
import { mountAsServer } from "./helpers/serverMount";
import { logger } from "../../utils/logger";

jest.setTimeout(30_000);

const USER = "zz-settled-turn-user";
// The album the recording added, monitored and searched for.
const ALBUM = { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess", mbid: "d0484284-1ee7-4157-951a-50f003cbcfb4" };
const OTHER = { artistName: "Brad Sucks", albumTitle: "Out of It", mbid: "5d2a4e7c-0000-4000-8000-00000000a0a1" };

const app = express().use(express.json());
app.use((req: any, _res, next) => {
    req.user = { id: USER, username: USER, role: "user" };
    next();
});
mountAsServer(app, "/discover", discoverRoutes, "/api/discover");
mountAsServer(app, "/notifications", notificationRoutes, "/api/notifications");
mountAsServer(app, "/releases", releasesRoutes, "/api/releases");

useMidWeekClock();
const { replay } = useLidarrCancelScenario();
// The listener's latest completed week is last week's, so that is the week the retry works on.
const LAST_WEEK = addWeeks(startOfWeek(new Date(), { weekStartsOn: WEEK_STARTS_ON }), -1);

const queue = () => (acquisitionService as any).albumQueue;
let concurrency: number;
let releaseSlot: () => void;
let lookup: jest.SpyInstance;
let infoLog: jest.SpyInstance;
let errorLog: jest.SpyInstance;

/** Another album holds the only slot in the album queue until `releaseSlot()`. */
function fillTheSlot() {
    const held = new Promise<void>((resolve) => { releaseSlot = resolve; });
    void queue().add(() => held);
}

/** Waits until `done` answers true, checking every 20 ms, for up to 10 s. */
async function until(done: () => boolean | Promise<boolean>, label: string) {
    for (let waited = 0; !(await done()); waited += 20) {
        if (waited > 10_000) throw new Error(`timed out waiting: ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

/** Whether a release download logged that it did not start. */
const saidDidNotStart = () => errorLog.mock.calls.some(([line]) => String(line).includes("Acquisition did not start"));

/** What Kima asked of Lidarr from `from` on. */
const askedSince = (from: number) => replay().asked.slice(from).map((a) => `${a.method} ${a.path}`);

beforeAll(async () => {
    connectJobOwners();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    concurrency = queue().concurrency;
    jest.spyOn(acquisitionService as never, "updateQueueConcurrency").mockResolvedValue(undefined as never);
    queue().concurrency = 1;
    // Lidarr is the only source.
    jest.spyOn(soulseekService, "isSetUp").mockResolvedValue(false);
    // The album's release group names its artist as the request does.
    lookup = jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue(
        answered({ "artist-credit": [{ artist: { name: ALBUM.artistName } }] }) as never);
    jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists").mockResolvedValue({ removed: 0, kept: 0, failed: [] });
    // The week's completed ending is not under test.
    jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
    infoLog = jest.spyOn(logger, "info"); // not silenced: it is how the retry case sees its loop end
    errorLog = jest.spyOn(logger, "error");
});

afterEach(async () => {
    releaseSlot?.();
    await queue().onAllSettled();
    queue().concurrency = concurrency;
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.unavailableAlbum.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe("a retried unavailable week cancelled while its loop runs", () => {
    it("starts none of its albums and counts none of them as failed; each keeps the cancel's reason", async () => {
        await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: LAST_WEEK, targetSongCount: 5, status: "completed", completedAt: new Date() },
        });
        for (const album of [ALBUM, OTHER]) {
            await prisma.unavailableAlbum.create({
                data: {
                    userId: USER, albumMbid: album.mbid, artistName: album.artistName, albumTitle: album.albumTitle,
                    similarity: 0.8, tier: "core", weekStartDate: LAST_WEEK,
                },
            });
        }
        fillTheSlot();

        const { body } = await request(app).post("/discover/retry-unavailable").expect(200);
        // The loop's first album waits for its turn.
        await until(() => queue().size === 1, "first album queued");
        await request(app).delete("/discover/batch").expect(200);
        const afterCancel = replay().asked.length;
        releaseSlot();
        await until(() => infoLog.mock.calls.some(([line]) => String(line).includes(`Batch ${body.batchId} handed to completion flow`)),
            "retry loop finished");
        await queue().onAllSettled();

        expect(askedSince(afterCancel)).toEqual([]);
        const jobs = await prisma.downloadJob.findMany({ where: { discoveryBatchId: body.batchId } });
        expect(jobs.map((j) => [j.status, j.error])).toEqual([
            ["failed", "Cancelled by user"],
            ["failed", "Cancelled by user"],
        ]);
        const week = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: body.batchId } });
        expect([week.status, week.completedAlbums, week.failedAlbums]).toEqual(["failed", 0, 0]);
        expect(lookup).not.toHaveBeenCalled();
    });
});

describe("a week album's tray retry", () => {
    it("whose week ends before the replacement's turn starts nothing, and the replacement keeps the week's reason", async () => {
        const week = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: new Date(), targetSongCount: 5, status: "downloading" },
        });
        const failed = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: `${ALBUM.artistName} - ${ALBUM.albumTitle}`, type: "album", status: "failed",
                error: "earlier failure", targetMbid: ALBUM.mbid, discoveryBatchId: week.id,
                metadata: { downloadType: "discovery", artistName: ALBUM.artistName, albumTitle: ALBUM.albumTitle, albumMbid: ALBUM.mbid },
            },
        });
        fillTheSlot();

        const { body } = await request(app).post(`/notifications/downloads/${failed.id}/retry`).expect(200);
        expect(body).toMatchObject({ success: true });
        await until(() => queue().size === 1, "replacement queued");
        expect(await discoverWeeklyService.failBatch(week.id, "Cancelled by user")).toBe(true);
        const afterEnding = replay().asked.length;
        releaseSlot();
        await queue().onAllSettled();
        await downloadJobs.whenIdle();

        expect(askedSince(afterEnding)).toEqual([]);
        const replacement = await prisma.downloadJob.findUniqueOrThrow({ where: { id: body.newJobId } });
        expect([replacement.status, replacement.error]).toEqual(["failed", "Cancelled by user"]);
        expect(lookup).not.toHaveBeenCalled();
    });
});

describe("a release download", () => {
    const download = () => request(app).post(`/releases/download/${ALBUM.mbid}`)
        .send({ artistName: ALBUM.artistName, albumTitle: ALBUM.albumTitle }).expect(200);

    it("the person cancels before its turn starts nothing, and keeps the cancel's reason", async () => {
        fillTheSlot();
        const { body } = await download();
        await until(() => queue().size === 1, "download queued");
        const job = await prisma.downloadJob.findUniqueOrThrow({ where: { id: body.jobId } });
        await simpleDownloadManager.stopAtLidarr([job], { reason: "Cancelled by user", remove: false });
        const afterCancel = replay().asked.length;
        releaseSlot();
        await queue().onAllSettled();
        await downloadJobs.whenIdle();

        expect(askedSince(afterCancel)).toEqual([]);
        expect(saidDidNotStart()).toBe(false);
        const settled = await prisma.downloadJob.findUniqueOrThrow({ where: { id: body.jobId } });
        expect([settled.status, settled.error]).toEqual(["failed", "Cancelled by user"]);
        expect(lookup).not.toHaveBeenCalled();
    });

    it("the person removes before its turn starts nothing", async () => {
        fillTheSlot();
        const { body } = await download();
        await until(() => queue().size === 1, "download queued");
        expect(await simpleDownloadManager.removeJobs([await prisma.downloadJob.findUniqueOrThrow({ where: { id: body.jobId } })])).toBe(1);
        const afterRemove = replay().asked.length;
        releaseSlot();
        await queue().onAllSettled();
        await downloadJobs.whenIdle();

        expect(askedSince(afterRemove)).toEqual([]);
        expect(saidDidNotStart()).toBe(false);
        expect(lookup).not.toHaveBeenCalled();
    });
});
