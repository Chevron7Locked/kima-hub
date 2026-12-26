/**
 * POST /downloads with type "artist" takes the whole catalogue the artist pages show:
 * every album/EP release group across every MusicBrainz page, with no 100-item cap,
 * and none of the release groups the discography filter excludes (live, compilation,
 * soundtrack, remix, ...). A discography lookup MusicBrainz could not answer fails
 * the request instead of quietly queueing nothing. The artist itself is asked at
 * interactive priority, the person waits on this request. The created album jobs'
 * starts run a few at a time, and every one starts. Real router and database; auth,
 * Lidarr, MusicBrainz and the download manager are stood in.
 */

jest.mock("../../middleware/auth", () => ({
    requireAcquirePermission: require("../../__tests__/helpers/acquireGateOff").acquireGateOff,
    requireAuthOrToken: (req: any, _res: any, next: any) => {
        req.user = { id: "dla_user" };
        next();
    },
    requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
// The queue module opens BullMQ connections at import; the route only enqueues scans after a start, not here.
jest.mock("../../workers/queues", () => require("./helpers/discoverMocks").discoverQueuesMock());

import express from "express";
import request from "supertest";
import downloadsRouter, { ARTIST_START_CONCURRENCY } from "../downloads";
import { prisma } from "../../utils/db";
import { lidarrService } from "../../services/lidarr";
import { musicBrainzService } from "../../services/musicbrainz";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";

// Creating 102 jobs through the route's real transaction takes well over Jest's 5 s default on a loaded host
// (ticket 30, ticket 153).
jest.setTimeout(30_000);

const mockAddArtist = jest.spyOn(lidarrService, "addArtist") as jest.Mock;
const mockGetArtist = jest.spyOn(musicBrainzService, "getArtist") as jest.Mock;
// "download all" reads the whole discography through the paging helper the artist pages read.
const mockGetAllReleaseGroups = jest.spyOn(musicBrainzService, "getAllReleaseGroups") as jest.Mock;
const mockStartDownload = jest.spyOn(simpleDownloadManager, "startDownload") as jest.Mock;
jest.spyOn(lidarrService, "isEnabled").mockResolvedValue(true);

const app = express();
app.use(express.json());
mountAsServer(app, "/downloads", downloadsRouter, "/api/downloads");

const USER = "dla_user";
const ARTIST = "d1b00000-1111-2222-3333-444455556666";

// Release group ids only MusicBrainz issues; the artist id above is the one the request carries.
const rgMbid = (i: number) => `d1a${String(i).padStart(5, "0")}-1111-2222-3333-444455556666`;
// 105 album/EP release groups: past 100 items, with three carrying an excluded
// secondary type and one carrying one the pages keep.
const SECONDARY_TYPES: Record<number, string> = {
    101: "Live",
    102: "Compilation",
    103: "Soundtrack",
    104: "Studio", // a type the pages keep.
};
const EXCLUDED = [101, 102, 103];
const releaseGroups = () =>
    Array.from({ length: 105 }, (_, i) => ({
        id: rgMbid(i),
        title: `Album ${String(i).padStart(3, "0")}`,
        "primary-type": "Album",
        ...(SECONDARY_TYPES[i] ? { "secondary-types": [SECONDARY_TYPES[i]] } : {}),
    }));

async function cleanup() {
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
}
const postArtist = () =>
    request(app).post("/downloads").send({ type: "artist", mbid: ARTIST, subject: "low" });
const queuedJobs = () =>
    prisma.downloadJob.findMany({ where: { userId: USER, type: "album" }, orderBy: { createdAt: "asc" } });
// The starts keep running after the reply; poll until they have all arrived (and finished).
const waitFor = async (predicate: () => boolean, what: string) => {
    const deadline = Date.now() + 15_000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
};

beforeEach(async () => {
    await cleanup();
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x" } });
    mockGetArtist.mockReset();
    mockGetAllReleaseGroups.mockReset();
    mockAddArtist.mockReset();
    mockStartDownload.mockReset().mockResolvedValue({ success: true });
});

afterAll(async () => {
    jest.restoreAllMocks();
    await cleanup();
    await prisma.$disconnect();
});

describe("POST /downloads for an artist", () => {
    beforeEach(() => {
        mockGetArtist.mockResolvedValue({ kind: "answered", value: { name: "Low" } });
        mockAddArtist.mockResolvedValue({ id: 7 });
    });

    it("queues every album/EP across all MusicBrainz pages, none with an excluded secondary type", async () => {
        mockGetAllReleaseGroups.mockResolvedValue({ kind: "answered", value: releaseGroups() });

        const res = await postArtist().expect(200);

        // The artist itself, at interactive priority: the person is waiting on this request.
        expect(mockGetArtist).toHaveBeenCalledWith(ARTIST, undefined, { interactive: true });
        // The whole-discography paging helper the artist pages read, for the same primary types, interactive.
        expect(mockGetAllReleaseGroups).toHaveBeenCalledWith(ARTIST, ["album", "ep"], { interactive: true });
        const queued = await queuedJobs();
        const mbids = queued.map((job) => job.targetMbid);
        expect(mbids).toHaveLength(102);
        for (let i = 0; i < 105; i++) {
            if (EXCLUDED.includes(i)) expect(mbids).not.toContain(rgMbid(i));
            else expect(mbids).toContain(rgMbid(i));
        }
        // The reply keeps its shape and names the same jobs the database holds.
        expect(res.body).toMatchObject({ status: "processing", albumCount: 102 });
        expect(res.body.id).toBe(res.body.jobs[0].id);
        const byId = (jobs: { id: string }[]) => [...jobs].sort((a, b) => a.id.localeCompare(b.id));
        expect(byId(res.body.jobs)).toEqual(
            byId(queued.map((job) => ({ id: job.id, subject: job.subject }))),
        );
    });

    it("starts the album jobs a few at a time and starts every one", async () => {
        // Ten albums, more than the route's start bound: the bound decides how many run at once.
        mockGetAllReleaseGroups.mockResolvedValue({ kind: "answered", value: releaseGroups().slice(0, 10) });
        let running = 0;
        let maxRunning = 0;
        // Each start holds its slot a moment, so how many overlap is the bound's doing, not timing luck.
        mockStartDownload.mockImplementation(async () => {
            running += 1;
            maxRunning = Math.max(maxRunning, running);
            await new Promise((resolve) => setTimeout(resolve, 100));
            running -= 1;
            return { success: true };
        });

        const res = await postArtist().expect(200);
        expect(res.body.albumCount).toBe(10);

        // The reply goes out while starts are still running; wait for every one to start and finish.
        await waitFor(
            () => mockStartDownload.mock.calls.length === 10 && running === 0,
            "every album job to start and finish",
        );

        // No more than the bound ran at once, and the bound is real: the overlap reached it.
        expect(maxRunning).toBe(ARTIST_START_CONCURRENCY);
        // Every created job was started, and no job that was not created was.
        const queued = await queuedJobs();
        expect(new Set(mockStartDownload.mock.calls.map((call) => call[0] as string))).toEqual(
            new Set(queued.map((job) => job.id)),
        );
    });

    it("fails the request when MusicBrainz cannot answer the discography, instead of queueing nothing", async () => {
        const logged = expectLog("error");
        mockGetAllReleaseGroups.mockResolvedValue({
            kind: "transient",
            error: { code: "ETIMEDOUT", message: "timeout" },
        });

        const res = await postArtist();

        expect(res.status).toBe(500);
        expect(logged).toHaveBeenCalledWith("Create download job error:", expect.any(Error));
        // The fault landed on the discography question, not on a later call.
        expect(mockGetAllReleaseGroups).toHaveBeenCalledTimes(1);
        expect(await queuedJobs()).toHaveLength(0);
    });

    it("answers an artist MusicBrainz has no albums for with an empty batch", async () => {
        mockGetAllReleaseGroups.mockResolvedValue({ kind: "absent", evidence: {} });

        const res = await postArtist().expect(200);

        expect(res.body).toMatchObject({ status: "processing", albumCount: 0, jobs: [] });
        expect(res.body.id).toBeNull();
        expect(await queuedJobs()).toHaveLength(0);
    });
});
