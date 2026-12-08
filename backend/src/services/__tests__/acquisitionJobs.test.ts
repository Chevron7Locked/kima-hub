/**
 * Acquisition settles its download job through the download-job module: a Soulseek album that downloads completes
 * its job with the track counts, one that falls short or finds nothing fails it with the reason, a Lidarr album that
 * will not start fails it, each with the failure marks, and a Discover batch the job belongs to is told. A job another
 * path settled first is left as it is. Real database; Soulseek, Lidarr and MusicBrainz are stubbed.
 */
jest.mock("../soulseek", () => ({
    soulseekService: { searchAndDownloadAlbum: jest.fn(), isSetUp: jest.fn() },
}));
jest.mock("../simpleDownloadManager", () => ({ simpleDownloadManager: { startDownload: jest.fn(), onLidarrGaveUp: jest.fn() } }));
jest.mock("../../utils/systemSettings", () => {
    const actual = jest.requireActual("../../utils/systemSettings");
    return { ...actual, getSystemSettings: jest.fn(actual.getSystemSettings) };
});
jest.mock("../musicbrainz", () => ({
    musicBrainzService: { getReleaseGroup: jest.fn().mockResolvedValue({ kind: "absent" }), getAlbumCatalogue: jest.fn() },
}));

import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { soulseekService } from "../soulseek";
import { simpleDownloadManager } from "../simpleDownloadManager";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import { acquisitionService, MAX_ACQUISITION_MS } from "../acquisitionService";
import { AcquisitionErrorType } from "../lidarr";
import { JOB_GONE, UNEXPECTED_FAILURE } from "../downloads/failureReason";
import { distributedLock } from "../../utils/distributedLock";
import { musicBrainzService } from "../musicbrainz";
import { LockHeldError, LockUnavailableError } from "../../utils/lockErrors";
import { getSystemSettings } from "../../utils/systemSettings";
import { downloadJobsTotal } from "../../utils/metrics";
import { config, useMusicFolder } from "../../config";
import fs from "fs";
import os from "os";
import path from "path";

jest.setTimeout(30_000);

const USER = "acquisition_jobs_user";
const search = soulseekService.searchAndDownloadAlbum as unknown as jest.Mock;
const startDownload = simpleDownloadManager.startDownload as unknown as jest.Mock;
const TRACKS = [{ title: "One" }, { title: "Two" }, { title: "Three" }, { title: "Four" }];
const REQUEST = { artistName: "Brad Sucks", albumTitle: "Guess Who's a Mess", mbid: "d0484284-1ee7-4157-951a-50f003cbcfb4", requestedTracks: TRACKS };

const soulseek = (job: { id: string }) =>
    (acquisitionService as any).acquireAlbumViaSoulseek(REQUEST, { userId: USER, existingJobId: job.id });
const lidarr = (job: { id: string }) =>
    (acquisitionService as any).acquireAlbumViaLidarr(REQUEST, { userId: USER, existingJobId: job.id });

// A Discover job gets no notices; a library job does.
const newJob = (downloadType: "discovery" | "library", status: string, extra: Record<string, unknown>) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, type: "album", status, subject: "Brad Sucks - Guess Who's a Mess",
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who's a Mess", downloadType },
            ...extra,
        },
    });
const newDiscoverJob = (status = "pending", extra: Record<string, unknown> = {}) => newJob("discovery", status, extra);
const newLibraryJob = (status = "pending", extra: Record<string, unknown> = {}) => newJob("library", status, extra);
const read = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
    connectJobOwners();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

beforeEach(() => {
    search.mockReset();
    startDownload.mockReset();
});

// The download counter, watched by a test and let go once the work its move started has drained.
const watched: jest.SpyInstance[] = [];
const countFailures = () => {
    const spy = jest.spyOn(downloadJobsTotal, "inc");
    watched.push(spy);
    return spy;
};

afterEach(async () => {
    // A queued attempt that skips its slot after a stop still takes the slot for a tick.
    await (acquisitionService as any).albumQueue.onAllSettled();
    await downloadJobs.whenIdle();
    watched.splice(0).forEach((spy) => spy.mockRestore());
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

describe("a Soulseek album", () => {
    it("completes its job with the track counts, and keeps the metadata it had", async () => {
        search.mockResolvedValue({ successful: 3 });
        const job = await newDiscoverJob();

        const result = await soulseek(job);

        expect(result).toMatchObject({ success: true, tracksDownloaded: 3, tracksTotal: 4 });
        const row = await read(job.id);
        expect(row).toMatchObject({ status: "completed", error: null });
        expect(row.completedAt).not.toBeNull();
        expect(row.metadata).toMatchObject({
            artistName: "Brad Sucks", currentSource: "soulseek", soulseekAttempts: 1, statusText: "Soulseek #1",
            tracksDownloaded: 3, tracksTotal: 4,
        });
    });

    it("runs its job while Soulseek downloads, so the never-started timeout leaves it alone", async () => {
        const job = await newDiscoverJob();
        let during: Awaited<ReturnType<typeof read>> | undefined;
        search.mockImplementation(async () => {
            during = await read(job.id);
            return { successful: 4 };
        });

        await soulseek(job);

        expect(during).toMatchObject({ status: "processing", attempts: 1 });
        expect(during!.startedAt).not.toBeNull();
        expect(during!.metadata).toMatchObject({ statusText: "Soulseek #1", downloadType: "discovery" });
    });

    it("fails its job when too few tracks come, with the counts", async () => {
        search.mockResolvedValue({ successful: 1 });
        const job = await newDiscoverJob();

        const result = await soulseek(job);

        expect(result).toMatchObject({ success: false, error: "Only 1/4 tracks found" });
        const row = await read(job.id);
        expect(row).toMatchObject({ status: "failed", error: "Only 1/4 tracks found" });
        expect(row.metadata).toMatchObject({ statusText: "Only 1/4 tracks found", tracksDownloaded: 1, tracksTotal: 4 });
        expect(row.metadata).toHaveProperty("failedAt");
    });

    it("fails its job when Soulseek finds nothing, or throws, with no raw error text", async () => {
        search.mockResolvedValueOnce({ successful: 0 }).mockRejectedValueOnce(new Error("slskd is down"));
        const none = await newDiscoverJob();
        const broken = await newDiscoverJob();

        await soulseek(none);
        await soulseek(broken);

        expect(await read(none.id)).toMatchObject({ status: "failed", error: "No tracks found on Soulseek (searched 4 tracks)" });
        expect((await read(none.id)).metadata).toHaveProperty("failedAt");
        expect(await read(broken.id)).toMatchObject({ status: "failed", error: UNEXPECTED_FAILURE });
        expect((await read(broken.id)).metadata).toHaveProperty("failedAt");
    });

    it("fails a whole album whose track list MusicBrainz could not give, with no raw error text", async () => {
        expectLog("warn");
        (musicBrainzService.getAlbumCatalogue as jest.Mock).mockResolvedValueOnce({
            kind: "transient", error: { code: "ECONNREFUSED", message: "connect ECONNREFUSED 10.0.0.5:443" },
        });
        const { requestedTracks: _tracks, ...wholeAlbum } = REQUEST;
        const job = await newDiscoverJob();

        const result = await (acquisitionService as any).acquireAlbumViaSoulseek(wholeAlbum, { userId: USER, existingJobId: job.id });

        const reason = "The track list could not be read from MusicBrainz";
        expect(result).toMatchObject({ success: false, error: reason });
        expect(await read(job.id)).toMatchObject({ status: "failed", error: reason });
    });

    it("records a cancel when the import was stopped mid-download", async () => {
        const controller = new AbortController();
        search.mockImplementation(async () => {
            controller.abort();
            throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
        });
        const job = await newDiscoverJob();

        const result = await (acquisitionService as any).acquireAlbumViaSoulseek(
            REQUEST, { userId: USER, existingJobId: job.id, signal: controller.signal }
        );

        expect(result).toMatchObject({ success: false, error: "Import cancelled" });
        expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
    });

    it("fails saying Soulseek took too long when its search aborts while the import is still running", async () => {
        search.mockRejectedValue(Object.assign(new Error("slskd search timed out"), { name: "AbortError" }));
        const job = await newDiscoverJob();

        const result = await soulseek(job);

        expect(result).toMatchObject({ success: false, error: "Soulseek took too long to answer" });
        expect(await read(job.id)).toMatchObject({ status: "failed", error: "Soulseek took too long to answer" });
    });

    it("records a cancel when the import's stored status stopped it mid-download", async () => {
        search.mockRejectedValue(new Error("slskd is down"));
        const stillOpen = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
        const job = await newDiscoverJob();

        const result = await (acquisitionService as any).acquireAlbumViaSoulseek(
            REQUEST, { userId: USER, existingJobId: job.id, stillOpen }
        );

        expect(result).toMatchObject({ success: false, error: "Import cancelled" });
        expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
    });

    it("fails with the download's own reason when the import's status cannot be read", async () => {
        search.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5030"), { code: "ECONNREFUSED" }));
        const stillOpen = jest.fn().mockResolvedValueOnce(true).mockRejectedValue(new Error("database gone"));
        const logged = expectLog("warn");
        const job = await newDiscoverJob();

        const result = await (acquisitionService as any).acquireAlbumViaSoulseek(
            REQUEST, { userId: USER, existingJobId: job.id, stillOpen }
        );

        expect(result).toMatchObject({ success: false, error: "Soulseek could not be reached" });
        expect(await read(job.id)).toMatchObject({ status: "failed", error: "Soulseek could not be reached" });
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("database gone"));
    });

    it("tells the Discover batch its job belongs to, so the batch moves on", async () => {
        search.mockResolvedValue({ successful: 4 });
        const batch = await prisma.discoveryBatch.create({
            data: {
                userId: USER, weekStart: new Date("2026-08-03T00:00:00.000Z"), targetSongCount: 1, totalAlbums: 1,
                status: "downloading",
            },
        });
        const job = await newDiscoverJob("pending", { discoveryBatchId: batch.id });

        await soulseek(job);
        await downloadJobs.whenIdle();

        expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
            status: "scanning", completedAlbums: 1,
        });
    });

    it("leaves a job another path settled first as it is", async () => {
        search.mockResolvedValue({ successful: 4 });
        const job = await newDiscoverJob("processing");
        await downloadJobs.cancel([job]);

        await soulseek(job);

        expect(await read(job.id)).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect((await read(job.id)).metadata).toMatchObject({ cancelled: true });
    });
});

describe("a Lidarr album", () => {
    it("fails its job when Lidarr will not start the download, with the failure marks", async () => {
        startDownload.mockResolvedValue({ success: false, error: "Lidarr has no such album" });
        const job = await newDiscoverJob();

        const result = await lidarr(job);

        expect(result).toMatchObject({ success: false, error: "Lidarr has no such album" });
        const row = await read(job.id);
        expect(row).toMatchObject({ status: "failed", error: "Lidarr has no such album" });
        expect(row.metadata).toMatchObject({ currentSource: "lidarr", lidarrAttempts: 1, statusText: "Lidarr has no such album" });
        expect(row.metadata).toHaveProperty("failedAt");
    });

    it("fails its job, not completes it, when Lidarr's reason is an empty string", async () => {
        startDownload.mockResolvedValue({ success: false, error: "" });
        const job = await newDiscoverJob();

        await lidarr(job);

        expect(await read(job.id)).toMatchObject({ status: "failed" });
    });

    it("fails its job when starting throws, and does not move back a job that was settled meanwhile", async () => {
        startDownload.mockRejectedValueOnce(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
        const job = await newDiscoverJob();
        await lidarr(job);
        expect(await read(job.id)).toMatchObject({ status: "failed", error: "Lidarr could not be reached" });

        startDownload.mockResolvedValueOnce({ success: false, error: "too late" });
        const settled = await newDiscoverJob("processing");
        await downloadJobs.complete([settled]);
        await lidarr(settled);
        expect(await read(settled.id)).toMatchObject({ status: "completed", error: null });
    });

    it("keeps what a webhook wrote to the job's metadata while the attempt was recorded", async () => {
        startDownload.mockResolvedValue({ success: true, outcome: "started", correlationId: "corr-1" });
        const job = await newDiscoverJob("processing", {
            metadata: { downloadType: "library", webhookNote: "kept", lidarrAttempts: 2 },
        });

        await lidarr(job);

        expect((await read(job.id)).metadata).toMatchObject({ webhookNote: "kept", lidarrAttempts: 3, statusText: "Lidarr #3" });
    });
});

describe("finding a job for an album by name, under a lock", () => {
    const BY_NAME = { artistName: "Zz Lock Artist", albumTitle: "Zz Lock Album" };
    const find = () => acquisitionService.findOrCreateDownloadJob(BY_NAME, { userId: USER });
    afterEach(async () => {
        jest.restoreAllMocks();
        await prisma.downloadJob.deleteMany({ where: { userId: USER, subject: "Zz Lock Artist - Zz Lock Album" } });
    });

    const holder = async () => {
        const held = await distributedLock.acquire(`download-job:${USER}:${BY_NAME.artistName}::${BY_NAME.albumTitle}:null`, 5000);
        if (held.outcome !== "acquired") throw new Error("expected the lock");
        return held.lease;
    };

    it("answers with the job of the request that holds the lock, once that request has made it", async () => {
        const lease = await holder();
        try {
            const asking = find();
            await new Promise((resolve) => setTimeout(resolve, 300));
            const made = await prisma.downloadJob.create({
                data: { userId: USER, type: "album", status: "pending", subject: "Zz Lock Artist - Zz Lock Album", metadata: {} },
            });

            expect(await asking).toMatchObject({ created: false, job: { id: made.id } });
        } finally {
            await lease.release();
        }
    });

    it("throws LockHeldError, making no job, only when the holder's job never appears", async () => {
        const lease = await holder();
        try {
            await expect(find()).rejects.toBeInstanceOf(LockHeldError);
            expect(await prisma.downloadJob.count({ where: { userId: USER, subject: "Zz Lock Artist - Zz Lock Album" } })).toBe(0);
        } finally {
            await lease.release();
        }
    });

    it("still makes the job, once, when Redis is down and there is no lock to take", async () => {
        jest.spyOn(distributedLock, "withLock").mockRejectedValue(new LockUnavailableError("download-job"));

        const first = await find();
        const second = await find();

        expect(first.created).toBe(true);
        expect(second).toMatchObject({ created: false, job: { id: first.job.id } });
    });
});

describe("a new album job", () => {
    it("keeps the songs an import asked for, so a source that carries it on later fetches only those", async () => {
        const { job } = await acquisitionService.findOrCreateDownloadJob(REQUEST, { userId: USER });

        expect((await read(job.id)).metadata).toMatchObject({ requestedTracks: TRACKS });
    });

    it("keeps no song list for a whole album", async () => {
        const { requestedTracks: _tracks, ...wholeAlbum } = REQUEST;
        const { job } = await acquisitionService.findOrCreateDownloadJob(wholeAlbum, { userId: USER });

        expect((await read(job.id)).metadata).not.toHaveProperty("requestedTracks");
    });
});

describe("finding a job for an album, on the active-album index's own key", () => {
    const MBID = "a0c10000-1111-2222-3333-444455556666";
    const find = () =>
        acquisitionService.findOrCreateDownloadJob({ artistName: "Brad Sucks", albumTitle: "Guess Who's a Mess", mbid: MBID }, { userId: USER });
    afterEach(async () => {
        await prisma.downloadJob.deleteMany({ where: { userId: USER, targetMbid: MBID } });
    });

    it("takes a running job of the album even when the listener dismissed it from the list", async () => {
        const running = await newDiscoverJob("processing", { targetMbid: MBID, cleared: true });

        const found = await find();

        expect(found).toMatchObject({ created: false, job: { id: running.id } });
    });

    it("makes an album job beside a track job that shares the target", async () => {
        const track = await newDiscoverJob("processing", { targetMbid: MBID, type: "track" });

        const found = await find();

        expect(found.created).toBe(true);
        expect(found.job.id).not.toBe(track.id);
        expect(found.job.type).toBe("album");
    });
});

describe("a fallback after the first source fails", () => {
    const settings = getSystemSettings as unknown as jest.Mock;
    const available = soulseekService.isSetUp as unknown as jest.Mock;
    const useSources = (downloadSource: "lidarr" | "soulseek", primaryFailureFallback: string | null) =>
        settings.mockResolvedValue({
            downloadSource, primaryFailureFallback, lidarrEnabled: true, lidarrUrl: "http://lidarr", lidarrApiKey: "key",
        });
    const acquire = () => acquisitionService.acquireAlbum(REQUEST, { userId: USER });
    const jobs = () => prisma.downloadJob.findMany({ where: { userId: USER } });

    beforeEach(() => available.mockResolvedValue(true));
    afterEach(async () => {
        const actual = jest.requireActual("../../utils/systemSettings");
        settings.mockImplementation(actual.getSystemSettings);
        available.mockReset();
    });

    it("carries on the job Lidarr could not start, so it completes when Soulseek downloads", async () => {
        useSources("lidarr", "soulseek");
        startDownload.mockResolvedValue({ success: false, error: "Lidarr has no such album" });
        search.mockResolvedValue({ successful: 4 });

        const result = await acquire();

        expect(result).toMatchObject({ success: true, source: "soulseek" });
        expect(startDownload.mock.calls[0][5]).toEqual({ leaveJobOpen: true, soulseekNext: true });
        expect(await jobs()).toHaveLength(1);
        const job = await read(result.downloadJobId!);
        expect(job).toMatchObject({ status: "completed", error: null });
        expect(job.metadata).not.toHaveProperty("failedAt");
    });

    it("carries on to Soulseek, on the same job, when Lidarr cannot be reached", async () => {
        useSources("lidarr", "soulseek");
        startDownload.mockResolvedValue({
            success: false, error: "Lidarr is not reachable", errorType: AcquisitionErrorType.LIDARR_UNAVAILABLE,
        });
        search.mockResolvedValue({ successful: 4 });

        const result = await acquire();

        expect(result).toMatchObject({ success: true, source: "soulseek" });
        expect(startDownload.mock.calls[0][5]).toMatchObject({ soulseekNext: true });
        expect(await jobs()).toEqual([expect.objectContaining({ status: "completed", error: null })]);
    });

    it("carries on the job Soulseek found nothing for, so it runs on in Lidarr", async () => {
        useSources("soulseek", "lidarr");
        search.mockResolvedValue({ successful: 0 });
        startDownload.mockResolvedValue({ success: true, outcome: "started", correlationId: "corr-1" });

        const result = await acquire();

        expect(result).toMatchObject({ success: true, source: "lidarr" });
        expect(await jobs()).toHaveLength(1);
        const job = await read(result.downloadJobId!);
        expect(job).toMatchObject({ status: "processing", error: null });
        expect(job.metadata).toMatchObject({ currentSource: "lidarr", soulseekAttempts: 1, lidarrAttempts: 1 });
        expect(job.metadata).not.toHaveProperty("failedAt");
    });

    it("fails the one job once, with each source's reason, when both sources fail", async () => {
        useSources("lidarr", "soulseek");
        startDownload.mockResolvedValue({ success: false, error: "Lidarr has no such album" });
        search.mockResolvedValue({ successful: 0 });

        const result = await acquire();
        await downloadJobs.whenIdle();

        expect(await jobs()).toHaveLength(1);
        expect(await read(result.downloadJobId!)).toMatchObject({
            status: "failed",
            error: "Lidarr: Lidarr has no such album; Soulseek: No tracks found on Soulseek (searched 4 tracks)",
        });
        expect(await prisma.notification.count({ where: { userId: USER, type: "download_failed" } })).toBe(1);
    });

    describe("a job another path settled while Lidarr's start was in flight", () => {
        // Lidarr is the only source set up, so a refused start has nowhere to fall back to.
        beforeEach(() => available.mockResolvedValue(false));

        // The user cancels the job from the tray after the attempt was recorded, while `startDownload` runs.
        const cancelledMeanwhile = (id: string) =>
            startDownload.mockImplementation(async () => {
                await prisma.downloadJob.update({ where: { id }, data: { status: "failed", error: "Cancelled by user" } });
                return { success: false, error: JOB_GONE };
            });

        it.each([
            ["an import that is still open", async () => true],
            ["a caller with no import", undefined],
        ])("answers stopped, with no failure logged or counted, for %s", async (_name, stillOpen) => {
            useSources("lidarr", null);
            const logged = expectLog("error");
            const counted = countFailures();
            const job = await newLibraryJob("processing");
            cancelledMeanwhile(job.id);

            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id, stillOpen });
            await downloadJobs.whenIdle();

            expect(result).toMatchObject({ success: false, stopped: true, downloadJobId: job.id });
            expect(startDownload).toHaveBeenCalledTimes(1);
            expect(logged).not.toHaveBeenCalled();
            expect(counted).not.toHaveBeenCalled();
            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Cancelled by user" });
        });

        it("still counts and logs a start Lidarr itself refused as a failure", async () => {
            useSources("lidarr", null);
            const logged = expectLog("error");
            const counted = countFailures();
            const job = await newLibraryJob("processing");
            startDownload.mockResolvedValue({ success: false, error: "Lidarr has no such album" });

            const result = await acquisitionService.acquireAlbum(
                REQUEST, { userId: USER, existingJobId: job.id, stillOpen: async () => true });

            expect(result).toMatchObject({ success: false, error: "Lidarr has no such album" });
            expect(result.stopped).toBeUndefined();
            expect(logged).toHaveBeenCalledWith(expect.stringContaining("Failed to start"));
            expect(counted).toHaveBeenCalledWith({ source: "unknown", status: "failed" });
        });
    });

    describe("the label a job both sources failed reads", () => {
        it("reads Lidarr's no-releases label when Soulseek fell short first", async () => {
            useSources("soulseek", "lidarr");
            search.mockResolvedValue({ successful: 1, files: [] });
            startDownload.mockResolvedValue({
                success: false, error: "No releases", errorType: AcquisitionErrorType.NO_RELEASES_AVAILABLE,
            });

            const result = await acquire();

            const job = await read(result.downloadJobId!);
            expect(job).toMatchObject({ status: "failed", error: "Soulseek: Only 1/4 tracks found; Lidarr: No releases" });
            expect(job.metadata).toMatchObject({ statusText: "No sources available" });
        });

        it("reads Lidarr's not-found label when Soulseek then found nothing", async () => {
            useSources("lidarr", "soulseek");
            startDownload.mockResolvedValue({
                success: false, error: "Album not found", errorType: AcquisitionErrorType.ALBUM_NOT_FOUND,
            });
            search.mockResolvedValue({ successful: 0 });

            const result = await acquire();

            expect((await read(result.downloadJobId!)).metadata).toMatchObject({ statusText: "Not in Lidarr" });
        });

        it("reads Lidarr not answering when Lidarr was down", async () => {
            useSources("lidarr", "soulseek");
            startDownload.mockResolvedValue({
                success: false, error: "Lidarr unavailable", errorType: AcquisitionErrorType.LIDARR_UNAVAILABLE,
            });
            search.mockResolvedValue({ successful: 0 });

            const result = await acquire();

            expect((await read(result.downloadJobId!)).metadata).toMatchObject({ statusText: "Lidarr not answering" });
        });

        it("reads Lidarr refused the API key when Lidarr refused it, and Soulseek still had its turn", async () => {
            useSources("lidarr", "soulseek");
            startDownload.mockResolvedValue({
                success: false, error: "Lidarr refused the API key", errorType: AcquisitionErrorType.LIDARR_KEY_REFUSED,
            });
            search.mockResolvedValue({ successful: 0 });

            const result = await acquire();

            expect(search).toHaveBeenCalled();
            const failed = await read(result.downloadJobId!);
            expect(failed.error).toMatch(/^Lidarr: Lidarr refused the API key; Soulseek: /);
            expect(failed.metadata).toMatchObject({ statusText: "Lidarr refused the API key" });
        });

        it("reads failed to start when Lidarr failed without a known reason", async () => {
            useSources("lidarr", "soulseek");
            startDownload.mockRejectedValue(new Error("socket hang up"));
            search.mockResolvedValue({ successful: 0 });

            const result = await acquire();

            expect((await read(result.downloadJobId!)).metadata).toMatchObject({ statusText: "Failed to start" });
        });
    });

    it("tries no fallback for a job the user cancelled while the first source ran", async () => {
        useSources("lidarr", "soulseek");
        startDownload.mockImplementation(async (jobId: string) => {
            await downloadJobs.cancel([{ id: jobId }]);
            return { success: false, error: "Lidarr has no such album" };
        });

        const counted = countFailures();
        const failed = jest.spyOn(downloadJobs, "fail");
        watched.push(failed);

        const result = await acquire();

        expect(result).toMatchObject({ success: false, stopped: true, error: "Download stopped" });
        expect(result.downloadJobId).toBe((await jobs())[0].id);
        expect(counted).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error: "Cancelled by user" })]);
    });

    it("tries the next source, and warns, when the check that the job is still active cannot be read", async () => {
        useSources("lidarr", "soulseek");
        startDownload.mockResolvedValue({ success: false, error: "Lidarr has no such album" });
        search.mockResolvedValue({ successful: 4 });
        const realRead = prisma.downloadJob.findUnique.bind(prisma.downloadJob) as (args: any) => Promise<unknown>;
        let faulted = false;
        const statusRead = jest.spyOn(prisma.downloadJob, "findUnique").mockImplementation(((args: any) => {
            if (faulted || Object.keys(args.select ?? {}).join() !== "status") return realRead(args);
            faulted = true;
            return Promise.reject(new Error("db down"));
        }) as any);
        const logged = expectLog("warn");

        try {
            const result = await acquire();

            expect(statusRead).toHaveBeenCalledWith(expect.objectContaining({ select: { status: true } }));
            expect(result).toMatchObject({ success: true, source: "soulseek" });
            expect(search).toHaveBeenCalledTimes(1);
            expect(logged).toHaveBeenCalledWith(expect.stringMatching(/is still active.*db down/));
            expect(await jobs()).toEqual([expect.objectContaining({ status: "completed", error: null })]);
        } finally {
            statusRead.mockRestore();
        }
    });

    it("downloads on, and warns, when the check that the import is still open cannot be read", async () => {
        useSources("soulseek", null);
        search.mockResolvedValue({ successful: 4 });
        const stillOpen = jest.fn().mockRejectedValue(new Error("db down"));
        const logged = expectLog("warn");

        const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, stillOpen });

        expect(result).toMatchObject({ success: true, source: "soulseek" });
        expect(stillOpen).toHaveBeenCalled();
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("db down"));
        expect(await jobs()).toEqual([expect.objectContaining({ status: "completed", error: null })]);
    });

    it("tries no second Soulseek search, and leaves the job open, when Lidarr gave up on it while it started", async () => {
        useSources("lidarr", "soulseek");
        startDownload.mockImplementation(async (jobId: string) => {
            await downloadJobs.fallBack([{ id: jobId }], { reason: "Lidarr gave up" }, prisma);
            return { success: true, outcome: "carriedOn" };
        });

        expect(await acquire()).toMatchObject({ success: true, outcome: "carriedOn" });

        expect(search).not.toHaveBeenCalled();
        expect(await jobs()).toEqual([expect.objectContaining({ status: "processing" })]);
    });

    it("tries no fallback for a job removed while Lidarr answered", async () => {
        useSources("lidarr", "soulseek");
        startDownload.mockImplementation(async (jobId: string) => {
            await prisma.downloadJob.delete({ where: { id: jobId } });
            return { success: false, error: "The download was cancelled or removed while it was starting" };
        });

        const counted = countFailures();
        const failed = jest.spyOn(downloadJobs, "fail");
        watched.push(failed);

        const result = await acquire();

        expect(result).toMatchObject({ success: false, stopped: true, error: "Download stopped" });
        expect(counted).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        expect(await jobs()).toHaveLength(0);
    });

    describe("a stopped import, with a job it carries on", () => {
        it("fails the job as cancelled when the signal had aborted before the attempt started", async () => {
            useSources("lidarr", "soulseek");
            const job = await newLibraryJob("processing");
            const controller = new AbortController();
            controller.abort();

            await expect(
                acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id, signal: controller.signal })
            ).rejects.toMatchObject({ name: "AbortError" });

            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
            expect(startDownload).not.toHaveBeenCalled();
        });

        it("fails the job as cancelled when the import is closed as the attempt starts", async () => {
            useSources("lidarr", "soulseek");
            const job = await newLibraryJob("processing");

            const result = await acquisitionService.acquireAlbum(
                REQUEST, { userId: USER, existingJobId: job.id, stillOpen: async () => false }
            );

            expect(result).toMatchObject({ success: false, error: "Import cancelled" });
            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
        });

        it("fails the job as cancelled when the import is closed before the first source starts", async () => {
            useSources("lidarr", "none");
            const job = await newLibraryJob("processing");
            let open = true;
            available.mockImplementation(async () => {
                open = false;
                return true;
            });

            const result = await acquisitionService.acquireAlbum(
                REQUEST, { userId: USER, existingJobId: job.id, stillOpen: async () => open }
            );

            expect(result).toMatchObject({ success: false, error: "Import cancelled" });
            expect(startDownload).not.toHaveBeenCalled();
            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
        });

        it("fails the job as cancelled when the signal aborts while the attempt runs", async () => {
            useSources("lidarr", "none");
            const job = await newLibraryJob("processing");
            const controller = new AbortController();
            startDownload.mockImplementation(async () => {
                controller.abort();
                return { success: false, error: "Lidarr has no such album" };
            });

            const failed = jest.spyOn(downloadJobs, "fail");
            watched.push(failed);

            await expect(
                acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id, signal: controller.signal })
            ).rejects.toMatchObject({ name: "AbortError" });

            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
            expect(failed).toHaveBeenCalledTimes(1);
        });

        it("answers what the attempt got when the caller's stop lands after Lidarr took the album", async () => {
            useSources("lidarr", "none");
            const job = await newLibraryJob("processing");
            const controller = new AbortController();
            startDownload.mockImplementation(async () => {
                controller.abort();
                return { success: true, outcome: "started", correlationId: "corr-1" };
            });
            const failed = jest.spyOn(downloadJobs, "fail");
            watched.push(failed);

            const result = await acquisitionService.acquireAlbum(
                REQUEST, { userId: USER, existingJobId: job.id, signal: controller.signal }
            );

            expect(result).toMatchObject({ success: true });
            expect(failed).not.toHaveBeenCalled();
            expect(await read(job.id)).toMatchObject({ status: "processing" });
        });

        it("answers a stop from the caller only once the running attempt has ended, and holds its slot until then", async () => {
            settings.mockResolvedValue({
                downloadSource: "lidarr", primaryFailureFallback: "none", soulseekConcurrentDownloads: 1,
                lidarrEnabled: true, lidarrUrl: "http://lidarr", lidarrApiKey: "key",
            });
            const job = await newLibraryJob("processing");
            const next = await newLibraryJob("processing");
            const controller = new AbortController();
            let ended = false;
            let endedWhenNextRan: boolean | undefined;
            startDownload.mockImplementationOnce(async () => {
                controller.abort();
                await new Promise((resolve) => setTimeout(resolve, 50));
                ended = true;
                return { success: false, error: "Lidarr has no such album" };
            });
            startDownload.mockImplementationOnce(async () => {
                endedWhenNextRan = ended;
                return { success: false, error: "Lidarr has no such album" };
            });

            const stopped = acquisitionService.acquireAlbum(
                REQUEST, { userId: USER, existingJobId: job.id, signal: controller.signal }
            );
            const waiting = acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: next.id });
            await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
            await waiting;

            expect(ended).toBe(true);
            expect(endedWhenNextRan).toBe(true);
            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
        });

        it("fails the job as cancelled, not with the first source's reason, when stopped between sources", async () => {
            useSources("lidarr", "soulseek");
            const job = await newLibraryJob("processing");
            let open = true;
            startDownload.mockImplementation(async () => {
                open = false;
                return { success: false, error: "Lidarr has no such album" };
            });
            const stillOpen = async () => open;
            const failed = jest.spyOn(downloadJobs, "fail");
            watched.push(failed);

            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id, stillOpen });

            expect(result).toMatchObject({ success: false, error: "Import cancelled" });
            expect(search).not.toHaveBeenCalled();
            expect(failed).toHaveBeenCalledTimes(1);
            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
        });
    });

    describe("an attempt that outlasts its limit", () => {
        const TIMED_OUT = "Acquisition timed out after 300s";
        const abortError = () => Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
        // The five-minute limit runs out when a test says so, from inside the call it outlasts.
        let expire: () => void;
        // The search stalls until its signal aborts, as a stalled slskd search does.
        const stallUntilAborted = () =>
            search.mockImplementation((...args: unknown[]) => {
                const signal = args[4] as AbortSignal;
                const stalled = new Promise((_resolve, reject) =>
                    signal.addEventListener("abort", () => reject(abortError()), { once: true }));
                expire();
                return stalled;
            });
        // The limit's timers still running, by the time each was set for: a limit that is paused has none.
        let limitTimers: Map<unknown, number>;
        beforeEach(() => {
            expire = () => { throw new Error("the limit was never set"); };
            limitTimers = new Map();
            const realSetTimeout = global.setTimeout;
            const realClearTimeout = global.clearTimeout;
            jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
                if (ms === undefined || ms > MAX_ACQUISITION_MS || ms < MAX_ACQUISITION_MS - 120_000) {
                    return (realSetTimeout as any)(fn, ms, ...rest);
                }
                expire = fn;
                const handle = realSetTimeout(() => undefined, 0);
                limitTimers.set(handle, ms);
                return handle;
            }) as any);
            jest.spyOn(global, "clearTimeout").mockImplementation(((handle: any) => {
                limitTimers.delete(handle);
                return realClearTimeout(handle);
            }) as any);
        });
        afterEach(async () => {
            // A queued attempt that skips its slot after a stop still takes the slot for a tick.
            await (acquisitionService as any).albumQueue.onAllSettled();
            (global.setTimeout as unknown as jest.SpyInstance).mockRestore();
            (global.clearTimeout as unknown as jest.SpyInstance).mockRestore();
        });

        describe("while its songs wait for a free download that other albums hold", () => {
            type Watch = (change: { waiting?: number; running?: number }) => void;
            const searchWatching = (steps: (watch: Watch) => void) =>
                search.mockImplementation(async (...args: unknown[]) => {
                    steps(args[5] as Watch);
                    return { successful: 4, files: [] };
                });

            it("does not run, so the wait is not part of the album's time", async () => {
                useSources("soulseek", "none");
                const job = await newLibraryJob("processing");
                const timers: number[] = [];
                searchWatching((watch) => {
                    watch({ waiting: 4 });
                    timers.push(limitTimers.size);
                    watch({ waiting: -1, running: 1 });
                    timers.push(limitTimers.size);
                    watch({ running: -1, waiting: -3 });
                });

                const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
                await downloadJobs.whenIdle();

                expect(result).toMatchObject({ success: true, tracksDownloaded: 4 });
                expect(timers).toEqual([0, 1]);
                expect(limitTimers.size).toBe(0);
            });

            it("starts again with the time it had left once a song of it downloads", async () => {
                useSources("soulseek", "none");
                const job = await newLibraryJob("processing");
                const realNow = Date.now.bind(Date);
                let skew = 0;
                jest.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
                let resumedFor: number | undefined;
                searchWatching((watch) => {
                    skew = 100_000;
                    watch({ waiting: 1 });
                    skew = 900_000;
                    watch({ waiting: -1, running: 1 });
                    resumedFor = [...limitTimers.values()][0];
                    watch({ running: -1 });
                });

                try {
                    await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
                } finally {
                    (Date.now as unknown as jest.SpyInstance).mockRestore();
                }

                expect(resumedFor).toBeLessThanOrEqual(MAX_ACQUISITION_MS - 100_000);
                expect(resumedFor).toBeGreaterThan(MAX_ACQUISITION_MS - 100_000 - 5_000);
            });

            it("keeps running while another of its songs downloads, so a stuck download still ends the album", async () => {
                useSources("soulseek", "none");
                const job = await newLibraryJob("processing");
                let running = -1;
                searchWatching((watch) => {
                    watch({ running: 1, waiting: 3 });
                    running = limitTimers.size;
                    watch({ running: -1, waiting: -3 });
                });

                await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });

                expect(running).toBe(1);
            });

            it("starts no timer when a song's download unwinds after the album has ended", async () => {
                useSources("soulseek", "none");
                const job = await newLibraryJob("processing");
                let late!: Watch;
                searchWatching((watch) => {
                    late = watch;
                    watch({ waiting: 1 });
                });

                await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
                late({ waiting: -1, running: 1 });
                late({ running: -1 });

                expect(limitTimers.size).toBe(0);
            });
        });

        it("stops, tries no further source, and fails the job it carries on once with the timeout", async () => {
            useSources("soulseek", "lidarr");
            const counted = countFailures();
            const job = await newLibraryJob("processing");
            stallUntilAborted();

            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
            await downloadJobs.whenIdle();

            expect(result).toMatchObject({ success: false, error: TIMED_OUT, stopped: true, timedOut: true });
            expect(counted).toHaveBeenCalledWith({ source: "unknown", status: "failed" });
            expect(startDownload).not.toHaveBeenCalled();
            expect(await read(job.id)).toMatchObject({ status: "failed", error: TIMED_OUT });
            expect(await prisma.notification.count({ where: { userId: USER, type: "download_failed" } })).toBe(1);
        });

        it("fails a job carried on from Lidarr with both sources' reasons and Lidarr's label", async () => {
            const job = await newLibraryJob("processing", {
                targetMbid: REQUEST.mbid,
                metadata: { artistName: REQUEST.artistName, albumTitle: REQUEST.albumTitle, downloadType: "library", requestedTracks: TRACKS },
            });
            stallUntilAborted();

            const result = await acquisitionService.carryOnFromLidarr(await read(job.id), {
                reason: "Every release failed", statusText: "No releases",
            });
            await downloadJobs.whenIdle();

            expect(result).toMatchObject({ success: false, error: TIMED_OUT });
            const row = await read(job.id);
            expect(row).toMatchObject({ status: "failed", error: `Lidarr: Every release failed; Soulseek: ${TIMED_OUT}` });
            expect(row.metadata).toMatchObject({ statusText: "No releases" });
        });

        it("settles the job once when the caller stops the import as the limit runs out", async () => {
            useSources("soulseek", "lidarr");
            const job = await newLibraryJob("processing");
            const controller = new AbortController();
            search.mockImplementation((...args: unknown[]) => {
                const signal = args[4] as AbortSignal;
                const stalled = new Promise((_resolve, reject) =>
                    signal.addEventListener("abort", () => {
                        controller.abort();
                        reject(abortError());
                    }, { once: true }));
                expire();
                return stalled;
            });

            await acquisitionService
                .acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id, signal: controller.signal })
                .catch((error) => error);
            await downloadJobs.whenIdle();

            expect(startDownload).not.toHaveBeenCalled();
            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
            expect(await prisma.notification.count({ where: { userId: USER, type: "download_failed" } })).toBe(1);
        });

        it("fails with the timeout when Soulseek's downloads come back short after the limit", async () => {
            useSources("soulseek", "none");
            const job = await newLibraryJob("processing");
            search.mockImplementation((...args: unknown[]) => {
                const signal = args[4] as AbortSignal;
                const short = new Promise((resolve) =>
                    signal.addEventListener("abort", () => resolve({ successful: 1, files: [] }), { once: true }));
                expire();
                return short;
            });

            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
            await downloadJobs.whenIdle();

            expect(result).toMatchObject({ success: false, error: TIMED_OUT });
            expect(await read(job.id)).toMatchObject({ status: "failed", error: TIMED_OUT });
            expect(await prisma.notification.count({ where: { userId: USER, type: "download_failed" } })).toBe(1);
        });

        it("keeps the songs and completes when Soulseek found enough before the limit", async () => {
            useSources("soulseek", "none");
            const job = await newLibraryJob("processing");
            search.mockImplementation(async () => {
                expire();
                return { successful: 3, files: [] };
            });

            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
            await downloadJobs.whenIdle();

            expect(result).toMatchObject({ success: true, tracksDownloaded: 3 });
            expect(await read(job.id)).toMatchObject({ status: "completed" });
        });

        describe("with real song files", () => {
            const startFolder = config.music.musicPath;
            const landedFiles = () => {
                const folder = fs.mkdtempSync(path.join(os.tmpdir(), "acq-limit-"));
                useMusicFolder(folder);
                const album = path.join(folder, "Brad Sucks", "Guess Who's a Mess");
                fs.mkdirSync(album, { recursive: true });
                const file = path.join(album, "01 One.flac");
                fs.writeFileSync(file, "x");
                return { folder, file };
            };
            afterEach(() => useMusicFolder(startFolder));

            it("keeps the songs that landed when the limit runs out and enough of them came", async () => {
                useSources("soulseek", "none");
                const { folder, file } = landedFiles();
                const job = await newLibraryJob("processing");
                search.mockImplementation(async () => {
                    expire();
                    return { successful: 3, failed: 1, files: [file], errors: [] };
                });

                try {
                    const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
                    await downloadJobs.whenIdle();

                    expect(result).toMatchObject({ success: true, tracksDownloaded: 3 });
                    expect(fs.existsSync(file)).toBe(true);
                } finally {
                    fs.rmSync(folder, { recursive: true, force: true });
                }
            });

            it("removes the songs when the person cancels the job after the limit ran out", async () => {
                useSources("soulseek", "none");
                const { folder, file } = landedFiles();
                const job = await newLibraryJob("processing");
                const counted = countFailures();
                search.mockImplementation(async () => {
                    expire();
                    await downloadJobs.cancel([job]);
                    return { successful: 3, failed: 1, files: [file], errors: [] };
                });

                try {
                    const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
                    await downloadJobs.whenIdle();

                    expect(result).toMatchObject({ success: false, stopped: true });
                    expect(result.timedOut).toBeUndefined();
                    expect(result.error).not.toBe(TIMED_OUT);
                    expect(counted).not.toHaveBeenCalled();
                    expect(fs.existsSync(file)).toBe(false);
                    expect(await read(job.id)).toMatchObject({ status: "failed", error: "Cancelled by user" });
                } finally {
                    fs.rmSync(folder, { recursive: true, force: true });
                }
            });

            it("removes the songs when the import is stopped after the limit ran out", async () => {
                useSources("soulseek", "none");
                const { folder, file } = landedFiles();
                let open = true;
                const counted = countFailures();
                search.mockImplementation(async () => {
                    expire();
                    open = false;
                    return { successful: 3, failed: 1, files: [file], errors: [] };
                });

                try {
                    const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, stillOpen: async () => open });
                    await downloadJobs.whenIdle();

                    expect(result).toMatchObject({ success: false, stopped: true, error: "Import cancelled" });
                    expect(result.timedOut).toBeUndefined();
                    expect(counted).not.toHaveBeenCalled();
                    expect(fs.existsSync(file)).toBe(false);
                } finally {
                    fs.rmSync(folder, { recursive: true, force: true });
                }
            });

            it("answers a stop from the caller only once the songs are removed, though the limit ran out first", async () => {
                useSources("soulseek", "none");
                const { folder, file } = landedFiles();
                const job = await newLibraryJob("processing");
                const controller = new AbortController();
                search.mockImplementation(async () => {
                    expire();
                    controller.abort();
                    return { successful: 3, failed: 1, files: [file], errors: [] };
                });

                try {
                    await expect(
                        acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id, signal: controller.signal })
                    ).rejects.toMatchObject({ name: "AbortError" });

                    expect(fs.existsSync(file)).toBe(false);
                    expect(await read(job.id)).toMatchObject({ status: "failed", error: "Import cancelled" });
                } finally {
                    fs.rmSync(folder, { recursive: true, force: true });
                }
            });
        });

        it("fails with the timeout when Lidarr gives up after the limit", async () => {
            useSources("lidarr", "none");
            const job = await newLibraryJob("processing");
            startDownload.mockImplementation(async () => {
                expire();
                return { success: false, error: "Lidarr is down" };
            });

            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
            await downloadJobs.whenIdle();

            expect(result).toMatchObject({ success: false, error: TIMED_OUT });
            expect(await read(job.id)).toMatchObject({ status: "failed", error: TIMED_OUT });
        });
    });

    it("tries no fallback when the import was stopped before the first source opened a job", async () => {
        useSources("soulseek", "lidarr");
        const viaLidarr = jest.spyOn(acquisitionService as any, "acquireAlbumViaLidarr");
        // Open for the loop's start, stopped by the time the Soulseek attempt looks.
        const stillOpen = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);

        try {
            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, stillOpen });

            expect(result).toMatchObject({ success: false, error: "Import cancelled" });
            expect(search).not.toHaveBeenCalled();
            expect(viaLidarr).not.toHaveBeenCalled();
            expect(await jobs()).toHaveLength(0);
        } finally {
            viaLidarr.mockRestore();
        }
    });

    it("tries no fallback when the import's signal aborted before the first source opened a job", async () => {
        useSources("soulseek", "lidarr");
        const viaLidarr = jest.spyOn(acquisitionService as any, "acquireAlbumViaLidarr");
        const controller = new AbortController();
        // Stored status stays open; the stop arrives through this process's signal only.
        const stillOpen = jest.fn()
            .mockResolvedValueOnce(true)
            .mockImplementation(async () => { controller.abort(); return true; });

        try {
            await expect(acquisitionService.acquireAlbum(
                REQUEST, { userId: USER, stillOpen, signal: controller.signal }
            )).rejects.toMatchObject({ name: "AbortError" });

            expect(viaLidarr).not.toHaveBeenCalled();
        } finally {
            viaLidarr.mockRestore();
        }
    });

    describe("a Soulseek album that falls short", () => {
        let folder: string;
        const startFolder = config.music.musicPath;
        const landed = () => {
            const album = path.join(folder, "Brad Sucks", "Guess Who's a Mess");
            fs.mkdirSync(album, { recursive: true });
            const file = path.join(album, "01 One.flac");
            fs.writeFileSync(file, "x");
            search.mockResolvedValue({ successful: 1, failed: 3, files: [file], errors: [] });
            return file;
        };

        beforeEach(() => {
            folder = fs.mkdtempSync(path.join(os.tmpdir(), "acq-partial-"));
            useMusicFolder(folder);
        });
        afterEach(() => {
            useMusicFolder(startFolder);
            fs.rmSync(folder, { recursive: true, force: true });
        });

        it("hands its files to Lidarr's start, which removes them once the whole album is coming", async () => {
            useSources("soulseek", "lidarr");
            const file = landed();
            startDownload.mockResolvedValue({ success: true, outcome: "started", correlationId: "corr-2" });

            await acquire();

            expect(startDownload.mock.calls[0][5]).toEqual({ leaveJobOpen: true, partialFiles: [file], soulseekNext: false });
            expect(fs.existsSync(file)).toBe(true);
        });

        it("keeps its files when no other source follows", async () => {
            useSources("soulseek", "none");
            const file = landed();

            await acquire();

            expect(fs.existsSync(file)).toBe(true);
        });

        it("stops when the person cancels its job, and removes the songs that landed", async () => {
            useSources("soulseek", "lidarr");
            const file = landed();
            let signal: AbortSignal | undefined;
            search.mockImplementation(async (_artist, _album, _tracks, _path, given: AbortSignal) => {
                signal = given;
                await downloadJobs.cancel(await jobs());
                return { successful: 1, failed: 3, files: [file], errors: [] };
            });

            const result = await acquire();

            expect(signal?.aborted).toBe(true);
            expect(result).toMatchObject({ success: false, stopped: true });
            expect(startDownload).not.toHaveBeenCalled();
            expect(fs.existsSync(file)).toBe(false);
            expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error: "Cancelled by user" })]);
        });

        it("stops when the person cancels its job, and removes every song, though all of them landed", async () => {
            useSources("soulseek", "none");
            const files = [landed(), path.join(folder, "Brad Sucks", "Guess Who's a Mess", "02 Two.flac")];
            fs.writeFileSync(files[1], "x");
            const counted = countFailures();
            search.mockImplementation(async () => {
                await downloadJobs.cancel(await jobs());
                return { successful: 4, failed: 0, files, errors: [] };
            });

            const result = await acquire();

            expect(result).toMatchObject({ success: false, stopped: true });
            expect(result.tracksDownloaded).toBeUndefined();
            expect(counted).not.toHaveBeenCalled();
            expect(files.some((file) => fs.existsSync(file))).toBe(false);
            expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error: "Cancelled by user" })]);
        });

        it("stops when its import is stopped, and removes every song, though all of them landed", async () => {
            useSources("soulseek", "none");
            const files = [landed(), path.join(folder, "Brad Sucks", "Guess Who's a Mess", "02 Two.flac")];
            fs.writeFileSync(files[1], "x");
            const counted = countFailures();
            let open = true;
            search.mockImplementation(async () => {
                open = false;
                return { successful: 4, failed: 0, files, errors: [] };
            });

            const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, stillOpen: async () => open });

            expect(result).toMatchObject({ success: false, stopped: true });
            expect(counted).not.toHaveBeenCalled();
            expect(files.some((file) => fs.existsSync(file))).toBe(false);
            expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error: "Import cancelled" })]);
        });

        it("stops when Lidarr imports its album, removes every song that landed, and leaves the job complete", async () => {
            useSources("soulseek", "lidarr");
            const files = [landed(), path.join(folder, "Brad Sucks", "Guess Who's a Mess", "02 Two.flac")];
            fs.writeFileSync(files[1], "x");
            let signal: AbortSignal | undefined;
            search.mockImplementation(async (_artist, _album, _tracks, _path, given: AbortSignal) => {
                signal = given;
                await downloadJobs.complete(await jobs());
                return { successful: 2, failed: 2, files, errors: [] };
            });

            const result = await acquire();

            expect(signal?.aborted).toBe(true);
            expect(result).toMatchObject({ success: true, source: "lidarr" });
            expect(startDownload).not.toHaveBeenCalled();
            expect(files.some((file) => fs.existsSync(file))).toBe(false);
            expect(await jobs()).toEqual([expect.objectContaining({ status: "completed", error: null })]);
        });

        it("removes its songs when Lidarr imports the album just as the download ends", async () => {
            useSources("soulseek", "lidarr");
            const files = [landed()];
            search.mockResolvedValue({ successful: 4, failed: 0, files, errors: [] });
            const complete = downloadJobs.complete;
            jest.spyOn(downloadJobs, "complete").mockImplementationOnce(async (settling, patch) => {
                await complete(await jobs());
                return complete(settling, patch);
            });

            const result = await acquire();

            expect(result).toMatchObject({ success: true, source: "lidarr" });
            expect(fs.existsSync(files[0])).toBe(false);
            expect(await jobs()).toEqual([expect.objectContaining({ status: "completed" })]);
        });

        it("removes its songs when Lidarr's import has completed the job but its listeners have not yet heard", async () => {
            useSources("soulseek", "lidarr");
            const files = [landed()];
            search.mockResolvedValue({ successful: 4, failed: 0, files, errors: [] });
            const complete = downloadJobs.complete;
            jest.spyOn(downloadJobs, "complete").mockImplementationOnce(async (settling, patch) => {
                await prisma.downloadJob.updateMany({ where: { userId: USER }, data: { status: "completed" } });
                return complete(settling, patch);
            });

            const result = await acquire();

            expect(result).toMatchObject({ success: true, source: "lidarr" });
            expect(fs.existsSync(files[0])).toBe(false);
        });

        it("removes the songs that landed when the import stops it", async () => {
            useSources("soulseek", "none");
            const file = landed();
            const stop = new AbortController();
            search.mockImplementation(async () => {
                stop.abort();
                return { successful: 1, failed: 3, files: [file], errors: [] };
            });

            await expect(acquisitionService.acquireAlbum(REQUEST, { userId: USER, signal: stop.signal }))
                .rejects.toMatchObject({ name: "AbortError" });

            expect(fs.existsSync(file)).toBe(false);
        });
    });

    describe("with no MusicBrainz id", () => {
        const { mbid: _mbid, ...NO_MBID } = REQUEST;
        const acquireNoMbid = () => acquisitionService.acquireAlbum(NO_MBID, { userId: USER });

        it("goes to Soulseek, not Lidarr, when Lidarr is the main source and no fallback is set", async () => {
            useSources("lidarr", "none");
            search.mockResolvedValue({ successful: 4 });

            const result = await acquireNoMbid();

            expect(result).toMatchObject({ success: true, source: "soulseek" });
            expect(search).toHaveBeenCalledTimes(1);
            expect(startDownload).not.toHaveBeenCalled();
            expect(await read(result.downloadJobId!)).toMatchObject({ status: "completed", error: null });
        });

        it("tries Soulseek once when Lidarr is the main source and Soulseek the fallback", async () => {
            useSources("lidarr", "soulseek");
            search.mockResolvedValue({ successful: 0 });

            const result = await acquireNoMbid();
            await downloadJobs.whenIdle();

            expect(result).toMatchObject({ success: false, error: "No tracks found on Soulseek (searched 4 tracks)" });
            expect(search).toHaveBeenCalledTimes(1);
            expect(startDownload).not.toHaveBeenCalled();
            expect(await jobs()).toEqual([
                expect.objectContaining({ status: "failed", error: "No tracks found on Soulseek (searched 4 tracks)" }),
            ]);
        });

        describe("or track list", () => {
            const { requestedTracks: _tracks, ...unfindable } = NO_MBID;
            const reason = "Album MBID or track list required";

            it("fails the job it carries on, with the reason", async () => {
                useSources("soulseek", "none");
                const job = await newLibraryJob();

                const result = await acquisitionService.acquireAlbum(unfindable, { userId: USER, existingJobId: job.id });
                await downloadJobs.whenIdle();

                expect(result).toMatchObject({ success: false, error: reason });
                expect(search).not.toHaveBeenCalled();
                expect(await read(job.id)).toMatchObject({ status: "failed", error: reason });
                expect(await prisma.notification.count({ where: { userId: USER, type: "download_failed" } })).toBe(1);
            });

            it("makes no job when it carries none on", async () => {
                useSources("soulseek", "none");

                const result = await acquisitionService.acquireAlbum(unfindable, { userId: USER });

                expect(result).toMatchObject({ success: false, error: reason });
                expect(search).not.toHaveBeenCalled();
                expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(0);
            });
        });
    });

    it("fails the job with a reason, not a throw, when no source is left to try", async () => {
        settings.mockResolvedValue({ downloadSource: "soulseek", primaryFailureFallback: null, lidarrEnabled: false });
        available.mockResolvedValueOnce(true).mockResolvedValue(false);
        const job = await newDiscoverJob("pending", { targetMbid: REQUEST.mbid });

        const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id });
        await downloadJobs.whenIdle();

        expect(result).toMatchObject({ success: false, error: "No download source can take this album" });
        expect(search).not.toHaveBeenCalled();
        expect(await read(job.id)).toMatchObject({ status: "failed", error: "No download source can take this album" });
    });

    describe("when an error escapes", () => {
        const failedNotices = () => prisma.notification.count({ where: { userId: USER, type: "download_failed" } });

        it("fails the job it carries on, with no raw error text, when the second source throws, with one notice", async () => {
            useSources("lidarr", "soulseek");
            startDownload.mockResolvedValue({ success: false, error: "Lidarr has no such album" });
            const job = await newLibraryJob("pending", { targetMbid: REQUEST.mbid });
            const viaSoulseek = jest.spyOn(acquisitionService as any, "acquireAlbumViaSoulseek")
                .mockRejectedValue(new Error("soulseek exploded"));

            try {
                await expect(
                    acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id })
                ).rejects.toThrow("soulseek exploded");
                await downloadJobs.whenIdle();

                expect(viaSoulseek).toHaveBeenCalledTimes(1);
                expect(search).not.toHaveBeenCalled();
                expect(await read(job.id)).toMatchObject({ status: "failed", error: UNEXPECTED_FAILURE });
                expect(await failedNotices()).toBe(1);
            } finally {
                viaSoulseek.mockRestore();
            }
        });

        it("fails the job it carries on with that reason when no source is set up, with one notice", async () => {
            settings.mockResolvedValue({ downloadSource: "soulseek", primaryFailureFallback: null, lidarrEnabled: false });
            available.mockResolvedValue(false);
            const job = await newLibraryJob("pending", { targetMbid: REQUEST.mbid });

            await expect(
                acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id })
            ).rejects.toThrow("No download sources configured");
            await downloadJobs.whenIdle();

            expect(await read(job.id)).toMatchObject({
                status: "failed",
                error: "No download sources configured. Please configure Soulseek or Lidarr in settings.",
            });
            expect(await failedNotices()).toBe(1);
        });

        it("leaves a job another path settled first as it is", async () => {
            settings.mockResolvedValue({ downloadSource: "soulseek", primaryFailureFallback: null, lidarrEnabled: false });
            available.mockResolvedValue(false);
            const job = await newLibraryJob("processing");
            await downloadJobs.cancel([job]);

            await expect(acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: job.id })).rejects.toThrow();
            await downloadJobs.whenIdle();

            expect(await read(job.id)).toMatchObject({ status: "failed", error: "Cancelled by user" });
            expect(await failedNotices()).toBe(0);
        });

        it("fails the job it carries on with that reason when an album with no id has no Soulseek, with one notice", async () => {
            const { mbid: _mbid, ...noMbid } = REQUEST;
            useSources("lidarr", "none");
            available.mockResolvedValue(false);
            const job = await newLibraryJob();

            await expect(
                acquisitionService.acquireAlbum(noMbid, { userId: USER, existingJobId: job.id })
            ).rejects.toThrow("Album MBID is required");
            await downloadJobs.whenIdle();

            expect(await read(job.id)).toMatchObject({
                status: "failed", error: "Album MBID is required when Soulseek is not available",
            });
            expect(await failedNotices()).toBe(1);
        });

        it("fails a job carried on from Lidarr with both reasons when the carry-on throws before Soulseek starts", async () => {
            const job = await newLibraryJob("processing", {
                targetMbid: REQUEST.mbid,
                metadata: { artistName: REQUEST.artistName, albumTitle: REQUEST.albumTitle, downloadType: "library" },
            });
            settings.mockRejectedValueOnce(new Error("settings could not be read"));

            await expect(
                acquisitionService.carryOnFromLidarr(await read(job.id), { reason: "Every release failed", statusText: "No releases" })
            ).rejects.toThrow("settings could not be read");
            await downloadJobs.whenIdle();

            expect(search).not.toHaveBeenCalled();
            const row = await read(job.id);
            expect(row).toMatchObject({
                status: "failed", error: `Lidarr: Every release failed; Soulseek: ${UNEXPECTED_FAILURE}`,
            });
            expect(row.metadata).toMatchObject({ statusText: "No releases" });
            expect(await failedNotices()).toBe(1);
        });
    });

    it("fails the job at once when no fallback follows", async () => {
        useSources("lidarr", "none");
        startDownload.mockResolvedValue({ success: false, error: "Lidarr has no such album" });

        await acquire();

        expect(startDownload.mock.calls[0][5]).toEqual({ leaveJobOpen: false, soulseekNext: false });
        expect(search).not.toHaveBeenCalled();
        expect(await jobs()).toEqual([expect.objectContaining({ status: "failed", error: "Lidarr has no such album" })]);
    });
});

describe("a job asked to carry on that no longer exists", () => {
    const gone = { id: "acquisition_jobs_gone" };

    it("is not downloaded through Soulseek, and no stand-in job is made", async () => {
        const count = () => prisma.downloadJob.count({ where: { userId: USER } });
        const before = await count();

        const counted = countFailures();

        const result = await soulseek(gone);

        expect(result).toMatchObject({ success: false, stopped: true, downloadJobId: gone.id, error: "Download stopped" });
        expect(counted).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
        expect(await count()).toBe(before);
    });

    it("answers stopped, and is not counted failed, with one source set up", async () => {
        const settings = getSystemSettings as unknown as jest.Mock;
        settings.mockResolvedValue({
            downloadSource: "soulseek", primaryFailureFallback: "none", lidarrEnabled: true, lidarrUrl: "http://lidarr", lidarrApiKey: "key",
        });
        (soulseekService.isSetUp as unknown as jest.Mock).mockResolvedValue(true);
        const counted = countFailures();

        const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: gone.id });

        expect(result).toMatchObject({ success: false, stopped: true, downloadJobId: gone.id, error: "Download stopped" });
        expect(counted).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
        settings.mockImplementation(jest.requireActual("../../utils/systemSettings").getSystemSettings);
    });

    it("is tried by neither source when both are set up", async () => {
        const settings = getSystemSettings as unknown as jest.Mock;
        settings.mockResolvedValue({
            downloadSource: "soulseek", primaryFailureFallback: "lidarr", lidarrEnabled: true, lidarrUrl: "http://lidarr", lidarrApiKey: "key",
        });
        (soulseekService.isSetUp as unknown as jest.Mock).mockResolvedValue(true);

        const counted = countFailures();

        const result = await acquisitionService.acquireAlbum(REQUEST, { userId: USER, existingJobId: gone.id });

        expect(result).toMatchObject({ success: false, stopped: true, downloadJobId: gone.id, error: "Download stopped" });
        expect(counted).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
        expect(startDownload).not.toHaveBeenCalled();
        settings.mockImplementation(jest.requireActual("../../utils/systemSettings").getSystemSettings);
    });

    it("is not sent to Lidarr", async () => {
        const result = await lidarr(gone);

        expect(result).toMatchObject({ success: false, stopped: true, downloadJobId: gone.id, error: "Download stopped" });
        expect(startDownload).not.toHaveBeenCalled();
    });
});

describe("the album queue with no settings stored", () => {
    it("runs at the stored default of 4", async () => {
        const settings = getSystemSettings as unknown as jest.Mock;
        const queue = (acquisitionService as any).albumQueue;
        try {
            settings.mockResolvedValue(null);
            queue.concurrency = 2;
            (acquisitionService as any).lastConcurrency = 2;

            await (acquisitionService as any).updateQueueConcurrency();

            expect(queue.concurrency).toBe(4);
        } finally {
            settings.mockImplementation(jest.requireActual("../../utils/systemSettings").getSystemSettings);
            queue.concurrency = 4;
            (acquisitionService as any).lastConcurrency = 4;
        }
    });
});
