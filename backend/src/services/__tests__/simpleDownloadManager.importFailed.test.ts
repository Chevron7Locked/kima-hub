/**
 * A Lidarr failure event changes only the job it names, by download id or album MBID,
 * each download id counts once, and the user's retry limit ends the job.
 */

import { prisma } from "../../utils/db";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { loadScenario } from "../../__tests__/helpers/lidarrReplay";
import { lidarrService } from "../lidarr";
import { simpleDownloadManager } from "../simpleDownloadManager";
import * as downloadJobs from "../downloads/jobs";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const { unmonitored, replay } = useLidarrCancelScenario();

// Lidarr's read of album 257 in the recorded `complete` run: with no tracks (seq 2365), then with all (seq 2370).
const albumRead = (seq: number) => loadScenario("complete").exchanges.filter((e) => e.seq === seq);
const WITHOUT_TRACKS = 2365;
const WITH_EVERY_TRACK = 2370;

const USER = "sdm_fail_user";
const OTHER = "sdm_fail_other";

const job = (id: string, data: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: { id, userId: USER, subject: id, type: "album", status: "processing", attempts: 1, ...data },
    });

const meta = async (id: string) =>
    ((await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).metadata as any) ?? {};

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
    for (const id of [USER, OTHER]) {
        await prisma.user.create({ data: { id, username: id, passwordHash: "x", role: "user", tokenVersion: 0 } });
    }
});

afterEach(async () => {
    await prisma.downloadJob.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await prisma.userDiscoverConfig.deleteMany({ where: { userId: USER } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: "dl-1" } });
    await prisma.lidarrReleaseOwed.deleteMany({ where: { lidarrAlbumId: 42 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
    await closeEngineConnections();
});

describe("onImportFailed", () => {
    it("leaves every job alone when neither the download id nor an MBID matches", async () => {
        await job("sdm_a", { lidarrRef: "dl-a", targetMbid: "mbid-a" });
        await job("sdm_b", { lidarrRef: "dl-b", targetMbid: "mbid-b" });

        const result = await simpleDownloadManager.onImportFailed("dl-unknown", "Import failed");

        expect(result.jobId).toBeUndefined();
        expect(await meta("sdm_a")).toEqual({});
        expect(await meta("sdm_b")).toEqual({});
    });

    it("fails the job whose current download failed", async () => {
        await job("sdm_a", { lidarrRef: "dl-a" });
        await job("sdm_b", { lidarrRef: "dl-b" });

        const result = await simpleDownloadManager.onImportFailed("dl-b", "missing tracks");

        expect(result).toEqual({ searchAgain: true, jobId: "sdm_b", retryingJobs: [] });
        expect(await meta("sdm_b")).toMatchObject({ previousDownloadIds: ["dl-b"] });
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_b" } })).attempts).toBe(2);
        expect(await meta("sdm_a")).toEqual({});
    });

    it("counts a download once when Lidarr reports it again after the job moved on", async () => {
        await job("sdm_a", { lidarrRef: "dl-1" });
        await simpleDownloadManager.onImportFailed("dl-1", "Import failed");
        await prisma.downloadJob.update({ where: { id: "sdm_a" }, data: { lidarrRef: "dl-2" } });

        const repeat = await simpleDownloadManager.onImportFailed("dl-1", "Manually marked as failed");
        const next = await simpleDownloadManager.onImportFailed("dl-2", "Import failed");

        expect(repeat).toEqual({ searchAgain: true, jobId: "sdm_a", retryingJobs: [] });
        expect(next).toEqual({ searchAgain: true, jobId: "sdm_a", retryingJobs: [] });
        expect(await meta("sdm_a")).toMatchObject({ previousDownloadIds: ["dl-1", "dl-2"] });
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).attempts).toBe(3);
    });

    it("ignores Lidarr's report of a download Kima removed itself", async () => {
        await job("sdm_a", { lidarrRef: "dl-1" });
        await prisma.handledDownload.create({ data: { downloadId: "dl-1", reason: "Single-track post" } });

        const result = await simpleDownloadManager.onImportFailed("dl-1", "Manually marked as failed");

        expect(result).toEqual({ searchAgain: false, retryingJobs: [] });
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).attempts).toBe(1);
    });

    it("matches by album MBID when the download id is new", async () => {
        await job("sdm_a", { targetMbid: "mbid-a" });

        const result = await simpleDownloadManager.onImportFailed("dl-x", "Import failed", "mbid-a");

        expect(result).toEqual({ searchAgain: true, jobId: "sdm_a", retryingJobs: [] });
    });

    it("leaves a job Soulseek carries alone when Lidarr's failed download names its album", async () => {
        await job("sdm_a", { targetMbid: "mbid-a", metadata: { currentSource: "soulseek", soulseekAttempts: 1 } });
        const before = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } });

        const result = await simpleDownloadManager.onImportFailed("dl-x", "Import failed", "mbid-a");

        expect(result).toEqual({ searchAgain: false, retryingJobs: [] });
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).toEqual(before);
    });

    it("stops Lidarr and fails the job at the default limit of three releases", async () => {
        await job("sdm_a", { lidarrRef: "dl-3", attempts: 3, lidarrAlbumId: 42 });

        const result = await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

        expect(result).toEqual({ searchAgain: false, jobId: "sdm_a", retryingJobs: [] });
        expect(unmonitored()).toEqual([[42]]);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } });
        expect(row.status).toBe("failed");
        expect(row.attempts).toBe(3);
    });

    it("on a replay, finishes a job whose last release was counted but not given up on, and searches nothing for it", async () => {
        await job("sdm_a", { lidarrRef: "dl-3", attempts: 3, lidarrAlbumId: 42, targetMbid: "sdm-mbid-42" });
        await downloadJobs.countFailedRelease({ id: "sdm_a", userId: USER }, { downloadId: "dl-3", reason: "Import failed" });

        const result = await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

        expect(result).toEqual({ searchAgain: false, jobId: "sdm_a", retryingJobs: [] });
        expect(unmonitored()).toEqual([[42]]);
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("failed");
    });

    it("on a replay, still searches for a job whose counted release was not its last", async () => {
        await job("sdm_a", { lidarrRef: "dl-1", attempts: 1, lidarrAlbumId: 42, targetMbid: "sdm-mbid-42" });
        await downloadJobs.countFailedRelease({ id: "sdm_a", userId: USER }, { downloadId: "dl-1", reason: "Import failed" });

        const result = await simpleDownloadManager.onImportFailed("dl-1", "Import failed");

        expect(result).toEqual({ searchAgain: true, jobId: "sdm_a", retryingJobs: [{ id: "sdm_a", lidarrAlbumId: 42 }] });
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("processing");
    });

    it("leaves the job failed and owing its stop when Lidarr will not stop watching the album at the limit", async () => {
        replay().refuse("PUT", "/api/v1/album/monitor");
        replay().refuse("GET", "/api/v1/album/42"); // nor says whether it still has the album
        await job("sdm_a", { lidarrRef: "dl-3", attempts: 3, lidarrAlbumId: 42, targetMbid: "sdm-mbid-42" });

        await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

        expect(unmonitored()).toEqual([[42]]);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } });
        expect(row.status).toBe("failed");
        expect((row.metadata as any).stopOwed).toEqual({ reason: "Every release failed: Import failed", remove: false });
        expect(await prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: 42 } })).toBe(0);
    });

    it("leaves the album watched at the limit while another download still wants it", async () => {
        await job("sdm_a", { lidarrRef: "dl-3", attempts: 3, lidarrAlbumId: 42, targetMbid: "sdm-mbid-42" });
        await job("sdm_b", { userId: OTHER, status: "pending", attempts: 0, targetMbid: "sdm-mbid-42" });

        await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

        expect(unmonitored()).toEqual([]);
        expect(await prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: 42 } })).toBe(0);
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("failed");
    });

    describe("a job at the limit that another download already finished", () => {
        const finishedElsewhere = async () => {
            await job("sdm_a", { lidarrRef: "dl-3", attempts: 3, lidarrAlbumId: 257, targetMbid: "sdm-mbid-257" });
            await job("sdm_b", { userId: OTHER, status: "completed", completedAt: new Date(), targetMbid: "sdm-mbid-257" });
        };
        const owed = () => prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: 257 } });
        afterEach(async () => {
            jest.restoreAllMocks();
            await prisma.lidarrReleaseOwed.deleteMany({ where: { lidarrAlbumId: 257 } });
        });

        it("owes the release when Lidarr refuses to let go of the album", async () => {
            replay().answerFrom(albumRead(WITHOUT_TRACKS));
            replay().refuse("PUT", "/api/v1/album/monitor");
            await finishedElsewhere();

            await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("completed");
            expect(await owed()).toBe(1);
        });

        it("drops the owed release and keeps the album watched when another job wants it again", async () => {
            replay().answerFrom(albumRead(WITHOUT_TRACKS));
            await finishedElsewhere();
            await job("sdm_c", { userId: OTHER, status: "pending", attempts: 0, targetMbid: "sdm-mbid-257" });

            await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("completed");
            expect(unmonitored()).toEqual([]);
            expect(await owed()).toBe(0);
        });

        it("keeps the release owed when a fault stops the payment right after the job is completed", async () => {
            replay().answerFrom(albumRead(WITHOUT_TRACKS));
            jest.spyOn(simpleDownloadManager as any, "payReleases").mockRejectedValue(new Error("process stopped"));
            await finishedElsewhere();

            await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("completed");
            expect(await owed()).toBe(1);
            expect(unmonitored()).toEqual([]);
        });

        it("settles nothing when the release cannot be owed", async () => {
            replay().answerFrom(albumRead(WITHOUT_TRACKS));
            jest.spyOn(simpleDownloadManager as any, "recordReleases").mockRejectedValue(new Error("could not write"));
            await finishedElsewhere();

            await expect(simpleDownloadManager.onImportFailed("dl-3", "Import failed")).rejects.toThrow("could not write");

            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("processing");
        });

        it("is completed and its album let go while Lidarr lacks tracks of it", async () => {
            replay().answerFrom(albumRead(WITHOUT_TRACKS));
            await finishedElsewhere();

            await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("completed");
            expect(unmonitored()).toEqual([[257]]);
        });

        it("is completed and its album left watched when Lidarr holds every track", async () => {
            replay().answerFrom(albumRead(WITH_EVERY_TRACK));
            await finishedElsewhere();

            await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("completed");
            expect(unmonitored()).toEqual([]);
            expect(await prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: 257 } })).toBe(0);
        });

        it("has its album let go when Lidarr's read of it fails", async () => {
            replay().refuse("GET", "/api/v1/album/257");
            await finishedElsewhere();

            await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("completed");
            expect(unmonitored()).toEqual([[257]]);
        });
    });

    describe("when Lidarr's read of an album gets no answer", () => {
        let release: (() => void) | undefined;
        let timeout: number;
        beforeEach(() => {
            timeout = (lidarrService as any).API_TIMEOUT_DEFAULT;
        });
        afterEach(async () => {
            release?.();
            jest.restoreAllMocks();
            (lidarrService as any).API_TIMEOUT_DEFAULT = timeout;
            lidarrService.reinitialize();
            await prisma.lidarrReleaseOwed.deleteMany({ where: { lidarrAlbumId: { in: [257, 258] } } });
        });

        it("reads once, and every job another download finished is completed with its album owed, with no payment asked", async () => {
            (lidarrService as any).API_TIMEOUT_DEFAULT = 400;
            lidarrService.reinitialize();
            const held = new Promise<void>((resolve) => (release = resolve));
            replay().whileAsked("GET", "/api/v1/album/", () => held);
            const wholeReads = jest.spyOn(lidarrService, "albumWhole");
            for (const [id, albumId] of [["sdm_a", 257], ["sdm_b", 258]] as const) {
                await job(id, { lidarrRef: "dl-3", attempts: 3, lidarrAlbumId: albumId, targetMbid: `sdm-mbid-${albumId}` });
                await job(`${id}_twin`, { userId: OTHER, status: "completed", completedAt: new Date(), targetMbid: `sdm-mbid-${albumId}` });
            }

            await simpleDownloadManager.onImportFailed("dl-3", "Import failed");

            expect(wholeReads).toHaveBeenCalledTimes(1);
            for (const [id, albumId] of [["sdm_a", 257], ["sdm_b", 258]] as const) {
                expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).status).toBe("completed");
                expect(await prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: albumId } })).toBe(1);
            }
            expect(unmonitored()).toEqual([]);
        });
    });

    it("names only the albums still under their limit, among the jobs it was told about, and lets the others go", async () => {
        await job("sdm_a", { lidarrRef: "dl-1", lidarrAlbumId: 41 });
        await job("sdm_b", { lidarrRef: "dl-1", lidarrAlbumId: 42, attempts: 3 });
        await job("sdm_c", { lidarrRef: "dl-1", lidarrAlbumId: 43 });

        const result = await simpleDownloadManager.onImportFailed("dl-1", "No tracks of it came", undefined, ["sdm_a", "sdm_b"]);

        expect(result.retryingJobs).toEqual([{ id: "sdm_a", lidarrAlbumId: 41 }]);
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_b" } })).status).toBe("failed");
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_c" } })).attempts).toBe(1);
        expect(unmonitored()).toEqual([[42]]);
    });

    it("uses the user's own retry limit", async () => {
        await prisma.userDiscoverConfig.create({ data: { userId: USER, maxRetryAttempts: 1 } });
        await job("sdm_a", { lidarrRef: "dl-1", attempts: 1 });

        const result = await simpleDownloadManager.onImportFailed("dl-1", "Import failed");

        expect(result.searchAgain).toBe(false);
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_a" } })).status).toBe("failed");
    });
});
