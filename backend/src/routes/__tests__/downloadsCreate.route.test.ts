/**
 * POST /downloads takes only a MusicBrainz id, refuses one MusicBrainz does not
 * know, and files an album under the artist its release group credits. Another
 * user's download of the same album is not a duplicate. An artist download
 * explains a refusal instead of failing with a server error. Real router and database;
 * auth, Lidarr, MusicBrainz and the download manager are stood in.
 */

jest.mock("../../middleware/auth", () => ({
    requireAcquirePermission: require("../../__tests__/helpers/acquireGateOff").acquireGateOff,
    requireAuthOrToken: (req: any, _res: any, next: any) => {
        req.user = { id: "dlc_user" };
        next();
    },
    requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
// The queue module opens BullMQ connections at import; the route only enqueues scans after a start, not here.
jest.mock("../../workers/queues", () => require("./helpers/discoverMocks").discoverQueuesMock());

import express from "express";
import request from "supertest";
import downloadsRouter from "../downloads";
import * as downloadJobs from "../../services/downloads/jobs";
import { lidarrService } from "../../services/lidarr";
import { musicBrainzService } from "../../services/musicbrainz";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { UserFacingError } from "../../utils/errors";
import { prisma } from "../../utils/db";
import { config } from "../../config";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";

jest.setTimeout(30_000);

const mockAddArtist = jest.spyOn(lidarrService, "addArtist") as jest.Mock;
const mockGetReleaseGroup = jest.spyOn(musicBrainzService, "getReleaseGroup") as jest.Mock;
const mockGetArtist = jest.spyOn(musicBrainzService, "getArtist") as jest.Mock;
const mockGetAllReleaseGroups = jest.spyOn(musicBrainzService, "getAllReleaseGroups") as jest.Mock;
const mockStartDownload = jest.spyOn(simpleDownloadManager, "startDownload") as jest.Mock;
jest.spyOn(lidarrService, "isEnabled").mockResolvedValue(true);

const app = express();
app.use(express.json());
mountAsServer(app, "/downloads", downloadsRouter, "/api/downloads");

const USER = "dlc_user";
const OTHER = "dlc_other";
const RG = "d1c00000-1111-2222-3333-444455556666";
const ALBUM = "d1c00001-1111-2222-3333-444455556666";
const LIBRARY_ALBUM = "d1c00002-1111-2222-3333-444455556666";
const MBIDS = [RG, ALBUM, LIBRARY_ALBUM];
const jobsOf = (userId = USER) => prisma.downloadJob.findMany({ where: { userId, targetMbid: { in: MBIDS } }, orderBy: { createdAt: "asc" } });

async function cleanup() {
    await prisma.downloadJob.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: "dlc_" } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: "dlc_" } } });
    await prisma.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
}
const post = (mbid: string) =>
    request(app).post("/downloads").send({
        type: "album",
        mbid,
        subject: "low - Things We Lost in the Fire",
        artistName: "low",
        albumTitle: "Things We Lost in the Fire",
    });

beforeEach(async () => {
    await cleanup();
    for (const id of [USER, OTHER]) await prisma.user.create({ data: { id, username: id, passwordHash: "x" } });
    mockGetReleaseGroup.mockReset();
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

const startedWith = async () => {
    await new Promise((r) => setImmediate(r));
    return mockStartDownload.mock.calls[0];
};

describe("POST /downloads", () => {
    it.each(["temp-abc", "clx0abcd0000abcd", ""])("refuses %p as an id", async (mbid) => {
        const res = await post(mbid);

        expect(res.status).toBe(400);
        expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(0);
    });

    it.each([
        { kind: "absent", evidence: {} },
        { kind: "permanent", error: { code: "HTTP_400", message: "bad id" } },
    ])("refuses an album MusicBrainz does not know ($kind)", async (answer) => {
        mockGetReleaseGroup.mockResolvedValue(answer);

        const res = await post(RG);

        expect(res.status).toBe(404);
        expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(0);
    });

    it("treats only the caller's own active job as a duplicate", async () => {
        mockGetReleaseGroup.mockResolvedValue({ kind: "answered", value: {} });
        const others = await prisma.downloadJob.create({
            data: { userId: OTHER, subject: "low - Things", type: "album", targetMbid: RG, status: "processing" },
        });

        const first = await post(RG).expect(200);
        const second = await post(RG).expect(200);

        // Another user's job is no duplicate; the caller's own is.
        expect(first.body.duplicate).toBeUndefined();
        expect(first.body.id).not.toBe(others.id);
        expect(second.body).toMatchObject({ id: first.body.id, duplicate: true });
        expect(await jobsOf()).toHaveLength(1);
        expect(await jobsOf(OTHER)).toHaveLength(1);
    });

    it("keeps the requested name when MusicBrainz is down", async () => {
        expectLog("warn");
        mockGetReleaseGroup.mockResolvedValue({
            kind: "transient",
            error: { code: "ETIMEDOUT", message: "timeout" },
        });

        const res = await post(RG);

        expect(res.status).toBe(200);
        const [job] = await jobsOf();
        expect(job.metadata).toMatchObject({ artistName: "low" });
    });

    it("files the album under the release group's credited artist", async () => {
        mockGetReleaseGroup.mockResolvedValue({
            kind: "answered",
            value: { "artist-credit": [{ artist: { id: "x", name: "Low" } }] },
            evidence: {},
        });

        const res = await post(RG);

        expect(res.status).toBe(200);
        const [job] = await jobsOf();
        expect(job).toMatchObject({ id: res.body.id, status: "pending", targetMbid: RG, type: "album" });
        expect(job.metadata).toMatchObject({ artistName: "Low", albumTitle: "Things We Lost in the Fire" });
    });

    it("starts the album with the names it was given", async () => {
        mockGetReleaseGroup.mockResolvedValue({ kind: "answered", value: {} });

        const res = await post(RG).expect(200);

        expect(await startedWith()).toEqual([res.body.id, "low", "Things We Lost in the Fire", RG]);
    });

    it("reads the names from the subject when they are not given", async () => {
        mockGetReleaseGroup.mockResolvedValue({ kind: "answered", value: {} });

        const res = await request(app).post("/downloads").send({ type: "album", mbid: RG, subject: "low - Things - We Lost" }).expect(200);

        expect(await startedWith()).toEqual([res.body.id, "low", "Things - We Lost", RG]);
    });

    it("answers a second request for the same album with the job already queued", async () => {
        mockGetReleaseGroup.mockResolvedValue({ kind: "answered", value: {} });
        const queued = await prisma.downloadJob.create({
            data: { userId: USER, subject: "low - Things", type: "album", targetMbid: RG, status: "processing" },
        });

        const res = await post(RG).expect(200);

        expect(res.body).toMatchObject({ id: queued.id, status: "processing", duplicate: true });
        expect(await jobsOf()).toHaveLength(1);
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("revokes an owed stop when the person asks for the album again", async () => {
        mockGetReleaseGroup.mockResolvedValue({ kind: "answered", value: {} });
        const held = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: "low - Things", type: "album", targetMbid: RG, status: "processing",
                metadata: { stopOwed: { reason: "Removed", remove: true } },
            },
        });

        const res = await post(RG).expect(200);

        expect(res.body).toMatchObject({ id: held.id, duplicate: true });
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: held.id } });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("revokes an owed stop even when the fresh ask loses the insert to that same row", async () => {
        mockGetReleaseGroup.mockResolvedValue({ kind: "answered", value: {} });
        // Two requests saw no row; this one's insert loses to a row that already owes its remove.
        const spy = jest.spyOn(downloadJobs, "create").mockImplementationOnce((async () => {
            await prisma.downloadJob.create({
                data: {
                    userId: USER, subject: "low - Things", type: "album", targetMbid: RG, status: "processing",
                    metadata: { stopOwed: { reason: "Removed", remove: true } },
                },
            });
            throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }) as never);

        const res = await post(RG).expect(200);
        spy.mockRestore();

        expect(res.body).toMatchObject({ duplicate: true });
        const [row] = await jobsOf();
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("makes an album job beside a track job that shares the album id", async () => {
        mockGetReleaseGroup.mockResolvedValue({ kind: "answered", value: {} });
        const track = await prisma.downloadJob.create({
            data: { userId: USER, subject: "low - Sunflower", type: "track", targetMbid: RG, status: "processing" },
        });

        const res = await post(RG).expect(200);

        expect(res.body.duplicate).toBeUndefined();
        expect(res.body.id).not.toBe(track.id);
        expect(await prisma.downloadJob.count({ where: { userId: USER, targetMbid: RG } })).toBe(2);
    });

    describe("artist", () => {
        const postArtist = () =>
            request(app).post("/downloads").send({ type: "artist", mbid: RG, subject: "low" });

        it("refuses an artist id MusicBrainz does not know", async () => {
            mockGetArtist.mockResolvedValue({ kind: "absent", evidence: {} });

            const res = await postArtist();

            expect(res.status).toBe(404);
            expect(mockAddArtist).not.toHaveBeenCalled();
        });

        it("tells the user where to set Lidarr profiles", async () => {
            mockGetArtist.mockResolvedValue({ kind: "answered", value: { name: "Low" } });
            mockAddArtist.mockRejectedValue(
                new UserFacingError("Lidarr's music folder /music has no default profiles. Set them in Lidarr, or choose them in Kima's Lidarr settings", 409)
            );

            const res = await postArtist();

            expect(res.status).toBe(409);
            expect(res.body.error).toMatch(/has no default profiles/);
            expect(mockAddArtist).toHaveBeenCalledWith(RG, "Low", config.music.musicPath);
        });

        it("queues one job per album, each in one batch, and skips an album already in the library", async () => {
            mockGetArtist.mockResolvedValue({ kind: "answered", value: { name: "Low" } });
            mockAddArtist.mockResolvedValue({ id: 7 });
            mockGetAllReleaseGroups.mockResolvedValue({
                kind: "answered",
                value: [
                    { id: ALBUM, title: "Ones and Sixes" },
                    { id: LIBRARY_ALBUM, title: "Double Negative" },
                ],
            });
            await prisma.artist.create({ data: { id: "dlc_art", name: "Low", normalizedName: "low", identityKey: "dlclow" } });
            await prisma.album.create({
                data: { id: "dlc_alb", rgMbid: LIBRARY_ALBUM, artistId: "dlc_art", identityKey: "dlc_ik", title: "Double Negative", primaryType: "Album", location: "LIBRARY" },
            });

            const res = await postArtist().expect(200);

            const jobs = await jobsOf();
            expect(jobs).toHaveLength(1);
            expect(res.body).toMatchObject({ albumCount: 1, jobs: [{ id: jobs[0].id, subject: "Low - Ones and Sixes" }] });
            expect(jobs[0]).toMatchObject({ targetMbid: ALBUM, artistMbid: RG, status: "pending" });
            const metadata = jobs[0].metadata as Record<string, unknown>;
            expect(Object.keys(metadata).sort()).toEqual(
                ["albumTitle", "artistMbid", "artistName", "batchId", "downloadType", "rootFolderPath"],
            );
            expect(await startedWith()).toEqual([jobs[0].id, "Low", "Ones and Sixes", ALBUM]);
        });

        it("holds back an album whose library job just failed, but not one whose Discover job just failed", async () => {
            mockGetArtist.mockResolvedValue({ kind: "answered", value: { name: "Low" } });
            mockAddArtist.mockResolvedValue({ id: 7 });
            mockGetAllReleaseGroups.mockResolvedValue({
                kind: "answered",
                value: [
                    { id: ALBUM, title: "Ones and Sixes" },
                    { id: LIBRARY_ALBUM, title: "Double Negative" },
                ],
            });
            const batch = await prisma.discoveryBatch.create({
                data: { userId: USER, weekStart: new Date("2026-08-03T00:00:00.000Z"), targetSongCount: 1, totalAlbums: 1, status: "downloading" },
            });
            const failed = { userId: USER, status: "failed", completedAt: new Date(), subject: "low - x" };
            await prisma.downloadJob.create({ data: { ...failed, type: "album", targetMbid: ALBUM } });
            await prisma.downloadJob.create({ data: { ...failed, type: "album", targetMbid: LIBRARY_ALBUM, discoveryBatchId: batch.id } });

            await postArtist().expect(200);

            const queued = (await jobsOf()).filter((job) => job.status === "pending");
            expect(queued.map((job) => job.targetMbid)).toEqual([LIBRARY_ALBUM]);
        });
    });
});

describe("GET /downloads", () => {
    it("is gone: the web and the app read active downloads from the notifications", async () => {
        await request(app).get("/downloads").expect(404);
    });
});
