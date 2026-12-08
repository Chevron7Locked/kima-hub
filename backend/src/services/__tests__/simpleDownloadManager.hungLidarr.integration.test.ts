/**
 * A Lidarr that answers reads and hangs writes (its database locked during a large import, say): once one ask in a run
 * gets no answer, that run asks Lidarr nothing more. `retryReleasesOwed` leaves the rest of its records owed, and a
 * `checkWaitingJobs` cycle leaves the jobs still owed an ask as they are for the next cycle. An error Lidarr answered
 * is an answer: the run goes on. Real test database; Lidarr answers as recorded in `junk-removed`.
 */

import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import type { ReplayServer } from "../../__tests__/helpers/replayServer";
import { loadScenario, startLidarrReplay, type LidarrReplay } from "../../__tests__/helpers/lidarrReplay";
import { clearDownloads, setUpPipeline, tearDownPipeline } from "./helpers/lidarrPipeline";
import type { ReconciliationSnapshot } from "../lidarr";

jest.setTimeout(60_000);

const USER = "sdm_hung_lidarr_user";
const ASK_TIMEOUT_MS = 400;
const ALBUMS = [
    { id: 265, mbid: "16f30346-886a-3144-9377-cbfceb32fd34", title: "Out of It" },
    { id: 283, mbid: "75947e63-09d5-4652-b6c7-55cebf2b5fee", title: "Naturally" },
    { id: 266, mbid: "10e85e9b-0f07-33d4-a927-18a273f86eca", title: "I Don't Know What I'm Doing" },
    { id: 267, mbid: "d0484284-1ee7-4157-951a-50f003cbcfb4", title: "Guess Who’s a Mess" },
];
const ALBUM_IDS = ALBUMS.map((a) => a.id);

let mb: ReplayServer;
let lidarr: LidarrReplay;
let lidarrModule: typeof import("../lidarr");
let manager: typeof import("../simpleDownloadManager").simpleDownloadManager;
let useLidarr: typeof import("../../__tests__/helpers/lidarrSettings").useLidarr;
let downloadJobs: typeof import("../downloads/jobs");
let release: () => void;
let claimed: string | undefined;
let timeout: number;

beforeAll(async () => {
    ({ mb, lidarr: lidarrModule, manager, useLidarr } = await setUpPipeline(USER));
    downloadJobs = await import("../downloads/jobs");
});

beforeEach(async () => {
    timeout = (lidarrModule.lidarrService as any).API_TIMEOUT_DEFAULT;
    (lidarrModule.lidarrService as any).API_TIMEOUT_DEFAULT = ASK_TIMEOUT_MS;
    const recorded = loadScenario("junk-removed");
    lidarr = await startLidarrReplay(recorded);
    lidarr.answerFrom(
        loadScenario("monitor-watch-again").exchanges.filter(
            (e) => e.method === "PUT" && e.path === "/api/v1/album/monitor" && (e.request as any).monitored === false
        )
    );
    await useLidarr(lidarr.url, { downloadSource: "lidarr", primaryFailureFallback: "none" });
    await redisClient.del(...ALBUMS.map((a) => `mb:rg:${a.mbid}`));
    lidarr.at(Math.max(...recorded.exchanges.map((e) => e.seq)));
});

afterEach(async () => {
    release?.();
    await lidarr.close();
    (lidarrModule.lidarrService as any).API_TIMEOUT_DEFAULT = timeout;
    lidarrModule.lidarrService.reinitialize();
    await downloadJobs.whenIdle();
    await clearDownloads(USER);
    await prisma.lidarrReleaseOwed.deleteMany({ where: { lidarrAlbumId: { in: ALBUM_IDS } } });
    if (claimed) await prisma.handledDownload.deleteMany({ where: { downloadId: claimed } });
    claimed = undefined;
});

afterAll(async () => {
    await tearDownPipeline(USER, mb);
});

/** Lidarr answers every read and holds every write until the test ends. */
const hangWrites = () => {
    const held = new Promise<void>((resolve) => (release = resolve));
    for (const method of ["PUT", "POST", "DELETE"]) lidarr.whileAsked(method, "/api", () => held);
};
/** Lidarr holds every ask of one kind until the test ends. */
const hangAsks = (method: string, path: string) => {
    const held = new Promise<void>((resolve) => (release = resolve));
    lidarr.whileAsked(method, path, () => held);
};
const writes = () => lidarr.asked.filter((a) => a.method !== "GET");
const asked = (method: string, path: string) => lidarr.asked.filter((a) => a.method === method && a.path.startsWith(path));

const emptySnapshot = (): ReconciliationSnapshot => ({
    queue: new Map(), queueItems: [], completeAlbumIds: new Set(), completeAlbumMbids: new Set(), fetchedAt: new Date(),
});
const owe = (albumId: number, extra: Record<string, unknown> = {}) =>
    prisma.lidarrReleaseOwed.create({
        data: { lidarrAlbumId: albumId, mbids: [], reason: "Already in the library", createdAt: new Date(Date.now() - 5 * 60_000), ...extra },
    });
const owedCount = () => prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: { in: ALBUM_IDS } } });
const waiting = (album: (typeof ALBUMS)[number], metadata: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, subject: `Brad Sucks - ${album.title}`, type: "album", targetMbid: album.mbid, lidarrAlbumId: album.id,
            status: "processing", attempts: 1,
            metadata: {
                artistName: "Brad Sucks", albumTitle: album.title, downloadType: "library", rootFolderPath: "/music",
                currentSource: "lidarr", searchFinishedAt: new Date(Date.now() - 60 * 60_000).toISOString(), ...metadata,
            },
        },
    });
const row = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });

describe("retryReleasesOwed while Lidarr hangs every write", () => {
    it("sends one write, and every record is still owed", async () => {
        hangWrites();
        for (const id of ALBUM_IDS) await owe(id);

        expect(await manager.retryReleasesOwed()).toBe(0);

        expect(writes()).toHaveLength(1);
        expect(await owedCount()).toBe(4);
    });

    it("sends one write when a download's removal is the ask that gets no answer", async () => {
        const queued = loadScenario("stalled-then-cancelled").exchanges.find((e) => e.seq === 2858)!;
        lidarr.answerFrom([queued]);
        hangWrites();
        await owe(ALBUM_IDS[0], { lidarrRef: (queued.response as any).records[0].downloadId });
        for (const id of ALBUM_IDS.slice(1)) await owe(id);

        expect(await manager.retryReleasesOwed()).toBe(0);

        expect(writes().map((a) => a.method)).toEqual(["DELETE"]);
        expect(await owedCount()).toBe(4);
    });

    it("keeps the removal claim when the download left the queue though the removal's reply never came", async () => {
        const queued = loadScenario("stalled-then-cancelled").exchanges.find((e) => e.seq === 2858)!;
        const downloadId = (queued.response as any).records[0].downloadId;
        claimed = downloadId;
        const queueGone = { ...queued, response: { ...(queued.response as any), records: [], totalRecords: 0 } };
        const undo = lidarr.answerFrom([queued]);
        const held = new Promise<void>((resolve) => (release = resolve));
        lidarr.whileAsked("DELETE", "/api", async () => {
            undo();
            lidarr.answerFrom([queueGone]);
            await held;
        });
        await owe(ALBUM_IDS[0], { lidarrRef: downloadId });

        await manager.retryReleasesOwed();

        expect(await prisma.handledDownload.count({ where: { downloadId } })).toBe(1);
    });

    it("pays every record again once Lidarr answers", async () => {
        hangWrites();
        for (const id of ALBUM_IDS) await owe(id);
        await manager.retryReleasesOwed();
        release();

        expect(await manager.retryReleasesOwed()).toBe(4);

        expect(await owedCount()).toBe(0);
    });
});

describe("retryReleasesOwed while Lidarr answers each write with an error", () => {
    it("asks for every record: an error Lidarr answered is an answer", async () => {
        lidarr.refuse("PUT", "/api/v1/album/monitor");
        lidarr.refuse("GET", "/api/v1/album/");
        for (const id of ALBUM_IDS) await owe(id);

        expect(await manager.retryReleasesOwed()).toBe(0);

        expect(asked("PUT", "/api/v1/album/monitor")).toHaveLength(4);
        expect(await owedCount()).toBe(4);
    });
});

describe("retryReleasesOwed while Lidarr refuses the API key", () => {
    it("is no answer: one write is sent, and every record stays owed", async () => {
        lidarr.refuse("PUT", "/api/v1/album/monitor", "refusedKey");
        lidarr.refuse("GET", "/api/v1/album/", "refusedKey");
        for (const id of ALBUM_IDS) await owe(id);

        expect(await manager.retryReleasesOwed()).toBe(0);

        expect(asked("PUT", "/api/v1/album/monitor")).toHaveLength(1);
        expect(await owedCount()).toBe(4);
    });
});

describe("retryReleasesOwed while Lidarr refuses the API key with its own 401 reply", () => {
    it("is no answer: one write is sent, and every record stays owed", async () => {
        lidarr.refuse("PUT", "/api/v1/album/monitor", "refusedKeyBodied");
        lidarr.refuse("GET", "/api/v1/album/", "refusedKeyBodied");
        for (const id of ALBUM_IDS) await owe(id);

        expect(await manager.retryReleasesOwed()).toBe(0);

        expect(asked("PUT", "/api/v1/album/monitor")).toHaveLength(1);
        expect(await owedCount()).toBe(4);
    });
});

describe("retryReleasesOwed when Lidarr's read after a refused unmonitor gets no answer", () => {
    it("asks of no other record", async () => {
        lidarr.refuse("PUT", "/api/v1/album/monitor");
        hangAsks("GET", "/api/v1/album/");
        for (const id of ALBUM_IDS) await owe(id);

        expect(await manager.retryReleasesOwed()).toBe(0);

        expect(asked("PUT", "/api/v1/album/monitor")).toHaveLength(1);
        expect(await owedCount()).toBe(4);
    });
});

describe("a waiting-jobs check while Lidarr hangs", () => {
    it("asks one write for jobs that each give up on Lidarr, and leaves the jobs after it as they are", async () => {
        hangWrites();
        const jobs = [];
        for (const album of ALBUMS) jobs.push(await waiting(album));
        const before = await Promise.all(jobs.map((j) => row(j.id)));

        await manager.checkWaitingJobs(emptySnapshot());

        expect(writes()).toHaveLength(1);
        expect((await row(jobs[0].id)).status).toBe("failed");
        for (const [i, job] of jobs.slice(1).entries()) {
            const after = await row(job.id);
            expect({ status: after.status, metadata: after.metadata, error: after.error }).toEqual({
                status: before[i + 1].status, metadata: before[i + 1].metadata, error: before[i + 1].error,
            });
        }
    });

    it("leaves the jobs after the first search ask that gets no answer, and handles them the next cycle", async () => {
        hangAsks("GET", "/api/v1/command");
        const jobs = [];
        for (const album of ALBUMS) jobs.push(await waiting(album, { searchFinishedAt: undefined, startedAt: new Date(Date.now() - 60 * 60_000).toISOString() }));
        const before = await Promise.all(jobs.map((j) => row(j.id)));

        await manager.checkWaitingJobs(emptySnapshot());

        expect(asked("GET", "/api/v1/command")).toHaveLength(1);
        for (const [i, job] of jobs.entries()) {
            const after = await row(job.id);
            expect({ status: after.status, metadata: after.metadata }).toEqual({ status: before[i].status, metadata: before[i].metadata });
        }

        release();
        await manager.checkWaitingJobs(emptySnapshot());

        for (const job of jobs) expect((await row(job.id)).status).toBe("failed");
    });

    it("leaves the jobs after a search status that gets no answer", async () => {
        hangAsks("GET", "/api/v1/command/");
        const jobs = [];
        for (const album of ALBUMS) jobs.push(await waiting(album, { searchCommandId: 951 + album.id }));
        const before = await Promise.all(jobs.map((j) => row(j.id)));

        await manager.checkWaitingJobs(emptySnapshot());

        expect(asked("GET", "/api/v1/command/")).toHaveLength(1);
        for (const [i, job] of jobs.slice(1).entries()) {
            const after = await row(job.id);
            expect({ status: after.status, metadata: after.metadata }).toEqual({ status: before[i + 1].status, metadata: before[i + 1].metadata });
        }
    });

    it("asks for every job when Lidarr answers each search status with an error", async () => {
        lidarr.refuse("GET", "/api/v1/command/");
        const jobs = [];
        for (const album of ALBUMS) jobs.push(await waiting(album, { searchCommandId: 951 + album.id }));

        await manager.checkWaitingJobs(emptySnapshot());

        expect(asked("GET", "/api/v1/command/")).toHaveLength(4);
    });
});

describe("a queue sync while Lidarr hangs every write", () => {
    it("asks one write for downloads Lidarr dropped, and the other jobs' stops stay owed", async () => {
        const queued = loadScenario("stalled-then-cancelled").exchanges.find((e) => e.seq === 2858)!;
        const first = (queued.response as any).records[0];
        const second = { ...first, id: first.id + 1, downloadId: `${first.downloadId.slice(0, -1)}0`, albumId: first.albumId + 1 };
        lidarr.answerFrom([{ ...queued, response: { ...(queued.response as any), records: [first, second], totalRecords: 2 } }]);
        hangWrites();
        const jobs = [];
        for (const [i, record] of [first, second].entries()) {
            jobs.push(
                await prisma.downloadJob.create({
                    data: {
                        userId: USER, subject: `Brad Sucks - ${record.id}`, type: "album", targetMbid: ALBUMS[i].mbid, lidarrAlbumId: record.albumId,
                        lidarrRef: record.downloadId, status: "processing", attempts: 1,
                        metadata: { artistName: "Brad Sucks", albumTitle: "Out of It", downloadType: "library", currentSource: "lidarr" },
                    },
                })
            );
        }

        for (let cycle = 0; cycle < 3; cycle++) await manager.syncWithLidarrQueue(emptySnapshot());

        expect(writes().map((a) => a.method)).toEqual(["DELETE"]);
        for (const job of jobs) expect((await row(job.id)).status).toBe("failed");
    });
});
