/**
 * A pending song's retry settles its download job through the download-job module: a download that lands completes
 * the job with the file's path, one that cannot be found or fetched fails it with the reason and the failure marks,
 * and a job someone cancelled meanwhile stays cancelled. A retry is the user's own request, so it sends no tray row.
 * Real database; Soulseek and the scan queue are stubbed.
 */
jest.mock("../soulseek", () => ({
    soulseekService: { isAvailable: jest.fn(), searchTrack: jest.fn(), downloadBestMatch: jest.fn() },
}));
jest.mock("../../workers/scanRequest", () => ({ requestScan: jest.fn().mockResolvedValue({ queued: true, jobId: "scan-1" }) }));

import { UNEXPECTED_FAILURE } from "../downloads/failureReason";
import { IntegrationError } from "../../utils/errors";
import type { DownloadJob, PlaylistPendingTrack } from "@prisma/client";
import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { config } from "../../config";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { soulseekService } from "../soulseek";
import { requestScan } from "../../workers/scanRequest";
import * as downloadJobs from "../downloads/jobs";
import {
    createRetryJob, downloadSources, findSources, NO_SOURCES, openRetryJob, retryPendingSongs, claimSongs, startPendingRetry,
} from "../pendingTrackRetry";
import { NO_ALBUM } from "../noAlbum";

jest.setTimeout(30_000);

const USER = "pending_retry_jobs_user";
const soulseek = soulseekService as unknown as Record<"isAvailable" | "searchTrack" | "downloadBestMatch", jest.Mock>;
const PENDING = {
    id: "pending-track-1", playlistId: "playlist-1", spotifyArtist: "Brad Sucks", spotifyTitle: "Dropping Out of School",
    spotifyAlbum: "I Don't Know What I'm Doing", albumMbid: null, artistMbid: null,
} as unknown as PlaylistPendingTrack;

const newJob = () => createRetryJob(USER, PENDING);
const read = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });
async function waitFor(done: () => Promise<boolean>) {
    for (let i = 0; i < 100; i++) {
        if (await done()) return;
        await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("never happened");
}
const trayRows = () => prisma.notification.count({ where: { userId: USER } });

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

beforeEach(() => {
    soulseek.isAvailable.mockReset().mockResolvedValue(true);
    soulseek.searchTrack.mockReset();
    soulseek.downloadBestMatch.mockReset();
    (requestScan as jest.Mock).mockClear();
});

it("refuses with 502, failing the job with the reason and the failure marks, when Soulseek is not set up", async () => {
    soulseek.isAvailable.mockResolvedValue(false);
    const job = await newJob();

    expect(await startPendingRetry(job, PENDING, "retry-pending-track")).toEqual({
        refused: { status: 502, error: "Soulseek is turned off or not set up" },
    });

    const row = await read(job.id);
    expect(row).toMatchObject({ status: "failed", error: "Soulseek is turned off or not set up" });
    expect(row.completedAt).not.toBeNull();
    expect(row.metadata).toMatchObject({ downloadType: "pending-track-retry", statusText: "Soulseek is turned off or not set up" });
    expect(row.metadata).toHaveProperty("failedAt");
    expect(soulseek.searchTrack).not.toHaveBeenCalled();
    expect(await trayRows()).toBe(0);
});

it("refuses with 502 and a plain reason, failing the job, when the search throws", async () => {
    expectLog("error");
    soulseek.searchTrack.mockRejectedValue(new Error("slskd GET /api/v0/searches: 500 {\"detail\":\"/var/slskd\"}"));
    const job = await newJob();

    expect(await startPendingRetry(job, PENDING, "retry-pending-track")).toEqual({
        refused: { status: 502, error: UNEXPECTED_FAILURE },
    });

    expect(await read(job.id)).toMatchObject({ status: "failed", error: UNEXPECTED_FAILURE });
});

it("keeps a reason written for a person when the search throws one", async () => {
    expectLog("error");
    soulseek.searchTrack.mockRejectedValue(new IntegrationError("Soulseek credentials not configured", "soulseek"));
    const job = await newJob();

    expect(await startPendingRetry(job, PENDING, "retry-pending-track")).toEqual({
        refused: { status: 502, error: "Soulseek credentials not configured" },
    });
});

it("refuses with 404 and the no-sources code, failing the job, when Soulseek has no files", async () => {
    soulseek.searchTrack.mockResolvedValue({ found: false, allMatches: [] });
    const job = await newJob();

    expect(await startPendingRetry(job, PENDING, "retry-pending-track")).toEqual({
        refused: { status: 404, error: NO_SOURCES, code: "NO_SOURCES" },
    });

    expect(await read(job.id)).toMatchObject({ status: "failed", error: NO_SOURCES });
    expect(soulseek.downloadBestMatch).not.toHaveBeenCalled();
});

it("starts the download in the background and says how many sources it found", async () => {
    soulseek.searchTrack.mockResolvedValue({ found: true, allMatches: [{ file: "a.flac" }, { file: "b.flac" }] });
    soulseek.downloadBestMatch.mockResolvedValue({ success: true, filePath: "/music/Brad Sucks/song.flac" });
    const job = await newJob();

    expect(await startPendingRetry(job, PENDING, "retry-pending-track")).toEqual({ started: { sourceCount: 2 } });

    await waitFor(async () => (await read(job.id)).status === "completed");
    expect(soulseek.downloadBestMatch).toHaveBeenCalledWith(
        "Brad Sucks", "Dropping Out of School", "I Don't Know What I'm Doing", [{ file: "a.flac" }, { file: "b.flac" }], config.music.musicPath
    );
    expect(requestScan).toHaveBeenCalledWith(expect.objectContaining({ source: "retry-pending-track", userId: USER }));
});

it("fails the job when Soulseek has no files for the song", async () => {
    soulseek.searchTrack.mockResolvedValue({ found: false, allMatches: [] });
    const job = await newJob();

    expect(await findSources(job, PENDING)).toEqual([]);

    expect(await read(job.id)).toMatchObject({ status: "failed", error: NO_SOURCES });
});

it("completes the job with the file's path, keeps its metadata, and asks for a scan", async () => {
    soulseek.downloadBestMatch.mockResolvedValue({ success: true, filePath: "/music/Brad Sucks/song.flac" });
    const job = await newJob();

    await downloadSources(job, PENDING, [{ file: "song.flac" }] as never, "/music", "playlist-retry");

    const row = await read(job.id);
    expect(row).toMatchObject({ status: "completed", error: null });
    expect(row.completedAt).not.toBeNull();
    expect(row.metadata).toMatchObject({
        downloadType: "pending-track-retry", pendingTrackId: PENDING.id, filePath: "/music/Brad Sucks/song.flac",
    });
    expect(requestScan).toHaveBeenCalledTimes(1);
    expect(await trayRows()).toBe(0);
});

it("fails the job when the download fails", async () => {
    soulseek.downloadBestMatch.mockResolvedValue({ success: false, error: "peer went offline" });
    const job = await newJob();

    await downloadSources(job, PENDING, [{ file: "song.flac" }] as never, "/music", "playlist-retry");

    const row = await read(job.id);
    expect(row).toMatchObject({ status: "failed", error: "peer went offline" });
    expect(row.metadata).toHaveProperty("failedAt");
    expect(requestScan).not.toHaveBeenCalled();
});

it("leaves a job cancelled while the download ran as cancelled", async () => {
    const job = await newJob();
    soulseek.downloadBestMatch.mockImplementation(async () => {
        await downloadJobs.cancel([job]);
        return { success: true, filePath: "/music/Brad Sucks/song.flac" };
    });

    await downloadSources(job as DownloadJob, PENDING, [{ file: "song.flac" }] as never, "/music", "playlist-retry");

    const row = await read(job.id);
    expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
    expect(row.metadata).toMatchObject({ cancelled: true });
    expect(row.metadata).not.toHaveProperty("filePath");
});

describe("a batch of pending songs", () => {
    let playlistId: string;
        // The rows are real: a batch reads each song's row when its turn comes.
    async function song(n: number, album = "Some Album") {
        const row = await prisma.playlistPendingTrack.create({
            data: {
                playlistId, spotifyArtist: PENDING.spotifyArtist, spotifyTitle: `Batch Song ${n}`, spotifyAlbum: album,
                sort: n, rank: `batch${n}`,
            },
        });
        return row;
    }
    const jobsOf = () => prisma.downloadJob.findMany({ where: { userId: USER, metadata: { path: ["playlistId"], equals: playlistId } }, orderBy: { subject: "asc" } });

    beforeAll(async () => {
        playlistId = (await prisma.playlist.create({ data: { userId: USER, name: "batch list" } })).id;
    });
    afterEach(async () => {
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        await prisma.playlistPendingTrack.deleteMany({ where: { playlistId } });
    });

    it("claims the songs with no retry running, and a song another batch holds is left out", async () => {
        const [first, second, third] = [await song(1), await song(2), await song(3)];
        await openRetryJob(USER, first);

        const claimed = await claimSongs(USER, [first, second, third]);
        const again = await claimSongs(USER, [first, second, third]);

        expect(claimed.map((p) => p.id)).toEqual([second.id, third.id]);
        expect(again).toEqual([]);
        expect(await jobsOf()).toHaveLength(1);
        soulseek.searchTrack.mockResolvedValue({ found: false, allMatches: [] });
        await retryPendingSongs(USER, claimed, "/music", "import-retry");
        // Its turn over, the song is free to be taken again.
        expect((await claimSongs(USER, [second])).map((p) => p.id)).toEqual([second.id]);
    });

    it("fetches the songs one after another, each settling its own job, and names the songs that failed", async () => {
        const songs = [await song(1), await song(2, NO_ALBUM), await song(3), await song(4)];
        soulseek.searchTrack.mockImplementation(async (_artist: string, title: string, album?: string) => {
            if (title === "Batch Song 3") return { found: false, allMatches: [] };
            if (title === "Batch Song 4") throw new Error("search broke");
            expect(album).toBe(title === "Batch Song 2" ? undefined : "Some Album");
            return { found: true, allMatches: [{ file: `${title}.flac` }] };
        });
        soulseek.downloadBestMatch.mockResolvedValue({ success: true, filePath: "/music/x.flac" });
        expectLog("error");

        const outcome = await retryPendingSongs(USER, await claimSongs(USER, songs), "/music", "import-retry");

        expect(outcome).toEqual({
            tried: 4,
            nothingFound: [`${PENDING.spotifyArtist} - Batch Song 3`],
            searchFailed: [`${PENDING.spotifyArtist} - Batch Song 4`],
        });
        expect((await jobsOf()).map((j) => j.status)).toEqual(["completed", "completed", "failed", "failed"]);
        expect(requestScan).toHaveBeenCalledTimes(2);
        expect(requestScan).toHaveBeenCalledWith(expect.objectContaining({ source: "import-retry", userId: USER }));
        // An album-less song is filed under its artist.
        expect(soulseek.downloadBestMatch).toHaveBeenCalledWith(PENDING.spotifyArtist, "Batch Song 2", PENDING.spotifyArtist, expect.anything(), "/music");
    });

    it("asks for one scan after the last song settles when the batch is told to, and none when nothing downloaded", async () => {
        const songs = [await song(1), await song(2), await song(3), await song(4)];
        soulseek.searchTrack.mockImplementation(async (_artist: string, title: string) =>
            title === "Batch Song 3" ? { found: false, allMatches: [] } : { found: true, allMatches: [{ file: `${title}.flac` }] });
        soulseek.downloadBestMatch.mockResolvedValue({ success: true, filePath: "/music/x.flac" });
        let statusesAtScan: string[] = [];
        (requestScan as jest.Mock).mockImplementationOnce(async () => {
            statusesAtScan = (await jobsOf()).map((j) => j.status);
            return { queued: true, jobId: "scan-full" };
        });

        await retryPendingSongs(USER, await claimSongs(USER, songs), "/music", "import-retry", { scanOnce: true });

        expect(requestScan).toHaveBeenCalledTimes(1);
        expect(requestScan).toHaveBeenCalledWith({ userId: USER, source: "import-retry", priority: 1, removeOnComplete: true });
        expect(statusesAtScan).toEqual(["completed", "completed", "failed", "completed"]);

        (requestScan as jest.Mock).mockClear();
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        soulseek.downloadBestMatch.mockResolvedValue({ success: false, error: "gone" });
        await retryPendingSongs(USER, await claimSongs(USER, songs), "/music", "import-retry", { scanOnce: true });
        expect(requestScan).not.toHaveBeenCalled();
    });

    it("still asks for the batch's scan when a database error stops it after some songs downloaded", async () => {
        const songs = [await song(1), await song(2)];
        soulseek.searchTrack.mockResolvedValue({ found: true, allMatches: [{ file: "a.flac" }] });
        soulseek.downloadBestMatch.mockResolvedValue({ success: true, filePath: "/music/x.flac" });
        const read = prisma.playlistPendingTrack.findUnique;
        const reads = jest.spyOn(prisma.playlistPendingTrack, "findUnique");
        reads.mockImplementationOnce(read as never).mockRejectedValueOnce(new Error("database went away"));

        await expect(
            retryPendingSongs(USER, await claimSongs(USER, songs), "/music", "import-retry", { scanOnce: true })
        ).rejects.toThrow("database went away");
        reads.mockRestore();

        expect(requestScan).toHaveBeenCalledTimes(1);
    });

    it("opens each song's job just before its own search, so a long list does not age its later jobs", async () => {
        const songs = [await song(1), await song(2), await song(3)];
        const seen: number[] = [];
        soulseek.searchTrack.mockImplementation(async () => {
            seen.push((await jobsOf()).length);
            return { found: false, allMatches: [] };
        });

        const outcome = await retryPendingSongs(USER, await claimSongs(USER, songs), "/music", "import-retry");

        expect(seen).toEqual([1, 2, 3]);
        expect(outcome.nothingFound).toHaveLength(3);
        expect(outcome.tried).toBe(3);
    });

    it("leaves out a song whose retry started after it was claimed", async () => {
        const [first, second] = [await song(1), await song(2)];
        const claimed = await claimSongs(USER, [first, second]);
        await openRetryJob(USER, first);
        soulseek.searchTrack.mockResolvedValue({ found: false, allMatches: [] });

        const outcome = await retryPendingSongs(USER, claimed, "/music", "import-retry");

        expect(outcome).toEqual({ tried: 1, nothingFound: [`${PENDING.spotifyArtist} - Batch Song 2`], searchFailed: [] });
        expect(soulseek.searchTrack).toHaveBeenCalledTimes(1);
    });

    it("skips a song whose row is gone by its turn, and lets a later batch take it again if it returns", async () => {
        const [first, second] = [await song(1), await song(2)];
        const claimed = await claimSongs(USER, [first, second]);
        await prisma.playlistPendingTrack.delete({ where: { id: first.id } });
        soulseek.searchTrack.mockResolvedValue({ found: false, allMatches: [] });

        const outcome = await retryPendingSongs(USER, claimed, "/music", "import-retry");

        expect(outcome.tried).toBe(1);
        expect((await claimSongs(USER, [second])).map((p) => p.id)).toEqual([second.id]);
    });
});
