/**
 * An import's album whose download job another path settled mid-start (the user cancelled it from the tray while
 * Lidarr's start was in flight), and the tracks of an import stopped meanwhile, come back from acquisition as stopped.
 * Placing logs them at debug and reports none as a failed album; a download Lidarr itself refused still is one. Real
 * database and acquisition; Soulseek, Lidarr's start and MusicBrainz are stubbed.
 */
import { prisma } from "../../utils/db";
import { redisClient, waitForRedisReady } from "../../utils/redis";
import * as systemSettings from "../../utils/systemSettings";
import { playlistImportService } from "../playlistImport";
import { jobLoggers } from "../playlistImport/jobState";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { JOB_GONE } from "../downloads/failureReason";
import { soulseekService } from "../soulseek";
import { acquisitionService } from "../acquisitionService";
import { musicBrainzService } from "../musicbrainz";
import * as downloadJobs from "../downloads/jobs";
import { downloadJobsTotal } from "../../utils/metrics";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import PQueue from "p-queue";

const USER = "zz-stopped-acquisition-user";
const MBID = "d0484284-1ee7-4157-951a-50f003cbcfb4";
/** The p-queue double's test-only drain: every queue's tasks, including ones running on after their stop. */
const allQueuesSettled = () => (PQueue as unknown as { onAllSettled(): Promise<void> }).onAllSettled();

const album = (name: string, albumMbid: string | null) => ({
    albumMbid, spotifyAlbumId: `sp-${name}`, albumName: name, artistName: "Brad Sucks", trackCount: 1,
    tracksNeeded: [{ title: "One", artist: "Brad Sucks" }, { title: "Two", artist: "Brad Sucks" }],
});
const previewOf = (albumsToDownload: unknown[]) => ({
    playlist: { id: "pl", name: "x", description: null, owner: "x", imageUrl: null, trackCount: 2 },
    matchedTracks: [], albumsToDownload, summary: { total: 2, inLibrary: 0, downloadable: 2, notFound: 0 },
}) as never;

const importRow = () =>
    prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "pl", playlistName: "x", status: "downloading", progress: 0,
            albumsTotal: 1, tracksTotal: 2, pendingTracks: [],
        },
    });
const snapshot = (id: string) => ({
    id, userId: USER, spotifyPlaylistId: "pl", playlistName: "x", status: "pending", progress: 0,
    albumsTotal: 1, albumsCompleted: 0, tracksMatched: 0, tracksTotal: 2, tracksDownloadable: 2,
    createdPlaylistId: null, error: null, sourceUrl: null, createdAt: new Date(), updatedAt: new Date(), pendingTracks: [],
});
const run = (id: string, albums: ReturnType<typeof album>[]) =>
    (playlistImportService as any).processImport(
        snapshot(id), albums.map((a) => a.albumMbid), previewOf(albums));

/** A job logger that records each call by method name, since placing reads the one registered for its import. */
const logCalls = (id: string) => {
    const calls: Record<string, unknown[][]> = {};
    jobLoggers.set(id, new Proxy({}, {
        get: (_target, method: string) => (...args: unknown[]) => { (calls[method] ??= []).push(args); },
    }) as never);
    return calls;
};

/** The import leaves downloading for the next phase, so the poll after the downloads' start ends. */
const handsOnAfterDownloads = (id: string) =>
    jest.spyOn(playlistImportService, "checkImportCompletion").mockImplementation((async () => {
        await prisma.spotifyImportJob.update({ where: { id }, data: { status: "scanning" } });
    }) as never);

beforeAll(async () => {
    await waitForRedisReady();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue({ kind: "absent" } as never);
});

afterEach(async () => {
    await allQueuesSettled();
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    const ids = (await prisma.spotifyImportJob.findMany({ where: { userId: USER }, select: { id: true } })).map((j) => j.id);
    await Promise.all(ids.map((id) => redisClient.del(`import:job:${id}`)));
    ids.forEach((id) => jobLoggers.delete(id));
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe("an album whose Lidarr start found its job settled", () => {
    const useLidarrOnly = () => {
        const actual = systemSettings.getSystemSettings;
        jest.spyOn(systemSettings, "getSystemSettings").mockImplementation((async () => ({
            ...(await actual()), downloadSource: "lidarr", primaryFailureFallback: null,
            lidarrEnabled: true, lidarrUrl: "http://lidarr", lidarrApiKey: "key", soulseekConcurrentDownloads: 1,
        })) as never);
        jest.spyOn(soulseekService, "isSetUp").mockResolvedValue(false);
    };

    it("is logged as stopped, not as a failed album or a failed download, while the import stays open", async () => {
        useLidarrOnly();
        const running = await importRow();
        const logged = logCalls(running.id);
        const failures = expectLog("error");
        const counted = jest.spyOn(downloadJobsTotal, "inc");
        handsOnAfterDownloads(running.id);
        // The user cancels the album's job from the tray while Lidarr's start is in flight.
        const start = jest.spyOn(simpleDownloadManager, "startDownload").mockImplementation((async (jobId: string) => {
            await prisma.downloadJob.update({ where: { id: jobId }, data: { status: "failed", error: "Cancelled by user" } });
            return { success: false, error: JOB_GONE };
        }) as never);

        await run(running.id, [album("Guess Who's a Mess", MBID)]);

        expect(start).toHaveBeenCalledTimes(1);
        expect(logged.logAlbumFailed).toBeUndefined();
        expect(failures).not.toHaveBeenCalled();
        expect(counted).not.toHaveBeenCalled();
        expect(logged.debug?.some(([line]) => String(line).startsWith("[Spotify Import] Stopped: "))).toBe(true);
        expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: running.id } }))
            .toMatchObject({ albumsCompleted: 1 });
    });

    it("is still a failed album when Lidarr itself refused the start", async () => {
        useLidarrOnly();
        const running = await importRow();
        const logged = logCalls(running.id);
        expectLog("error");
        handsOnAfterDownloads(running.id);
        jest.spyOn(simpleDownloadManager, "startDownload")
            .mockResolvedValue({ success: false, error: "Lidarr has no such album" });

        await run(running.id, [album("Guess Who's a Mess", MBID)]);

        expect(logged.logAlbumFailed).toEqual([["Guess Who's a Mess", "Brad Sucks", "Lidarr has no such album"]]);
    });
});

describe("an album that outlasted its time limit", () => {
    it("is still a failed album, though acquisition ended it as stopped", async () => {
        const running = await importRow();
        const logged = logCalls(running.id);
        handsOnAfterDownloads(running.id);
        const acquire = jest.spyOn(acquisitionService, "acquireAlbum").mockResolvedValue(
            { success: false, error: "Acquisition timed out after 300s", stopped: true, timedOut: true });

        await run(running.id, [album("Guess Who's a Mess", MBID)]);

        expect(acquire).toHaveBeenCalledTimes(1);
        expect(logged.logAlbumFailed).toEqual([["Guess Who's a Mess", "Brad Sucks", "Acquisition timed out after 300s"]]);
    });
});

describe("the tracks of an import that was stopped meanwhile", () => {
    it("are logged as stopped, and no album is reported failed", async () => {
        jest.spyOn(soulseekService, "isAvailable").mockResolvedValue(true);
        const search = jest.spyOn(soulseekService, "searchAndDownloadBatch");
        const running = await importRow();
        const logged = logCalls(running.id);
        // Another process cancels the import after the worker opened it, before the tracks' turn.
        const actual = systemSettings.getSystemSettings;
        jest.spyOn(systemSettings, "getSystemSettings").mockImplementation((async () => {
            await prisma.spotifyImportJob.update({ where: { id: running.id }, data: { status: "cancelled" } });
            return actual();
        }) as never);

        await run(running.id, [album("Unknown Album", null)]);

        expect(search).not.toHaveBeenCalled();
        expect(logged.logAlbumFailed).toBeUndefined();
        expect(logged.debug?.some(([line]) => String(line).startsWith("[Spotify Import] Stopped: "))).toBe(true);
    });

    it("are counted stopped, not downloaded, when the stop lands during the batch's searches", async () => {
        jest.spyOn(soulseekService, "isAvailable").mockResolvedValue(true);
        const running = await importRow();
        const logged = logCalls(running.id);
        // The searches the stop aborted come back with no word of their own, as the real batch returns them.
        jest.spyOn(soulseekService, "searchAndDownloadBatch").mockImplementation((async () => {
            await prisma.spotifyImportJob.update({ where: { id: running.id }, data: { status: "cancelled" } });
            const rejected = { downloaded: false, error: "Search rejected: AbortError" };
            return { successful: 0, failed: 2, files: [], errors: [rejected.error, rejected.error], outcomes: [rejected, rejected] };
        }) as never);

        await run(running.id, [album("Unknown Album", null)]);

        expect(logged.logAlbumFailed).toBeUndefined();
        expect(logged.info?.some(([line]) => String(line).startsWith("Unknown Album tracks success"))).toBeFalsy();
        expect(logged.debug?.some(([line]) => String(line).startsWith("[Spotify Import] Stopped: "))).toBe(true);
    });
});

describe("an import run before any settings were stored", () => {
    it("downloads albums at the stored default of 4 at a time, not one", async () => {
        jest.spyOn(systemSettings, "getSystemSettings").mockResolvedValue(null as never);
        const running = await importRow();
        handsOnAfterDownloads(running.id);
        let inFlight = 0;
        let widest = 0;
        jest.spyOn(acquisitionService, "acquireAlbum").mockImplementation((async () => {
            widest = Math.max(widest, ++inFlight);
            await new Promise((resolve) => setTimeout(resolve, 20));
            inFlight--;
            return { success: true };
        }) as never);
        const albums = [0, 1, 2, 3, 4].map((n) => album(`Album ${n}`, `d0484284-1ee7-4157-951a-50f003cbcf0${n}`));

        await run(running.id, albums);

        expect(widest).toBe(4);
    });
});
