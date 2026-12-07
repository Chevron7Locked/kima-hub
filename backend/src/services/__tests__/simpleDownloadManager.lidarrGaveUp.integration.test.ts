/**
 * A job Lidarr gave up on that no other source takes fails owing its stop, and the stop runs at once: Lidarr lets go of
 * its download and stops watching its album, unless another active job wants them. Lidarr 3.1.6.5079 answers as
 * recorded (`nothing-found`, `junk-removed`, `bundle`, `stalled-then-cancelled`); those runs hold no unmonitor, so its
 * reply is the one `monitor-watch-again` recorded. Real test database; Soulseek is not set as the fallback.
 */

import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import type { ReplayServer } from "../../__tests__/helpers/replayServer";
import { DELETED_ALBUM, deletedAlbumReplies, loadScenario, startLidarrReplay, type LidarrReplay, type LidarrScenario } from "../../__tests__/helpers/lidarrReplay";
import { clearDownloads, setUpPipeline, tearDownPipeline } from "./helpers/lidarrPipeline";
import type { ReconciliationSnapshot } from "../lidarr";

jest.setTimeout(90_000);

const USER = "sdm_lidarr_gave_up_user";
const OTHER_USER = "sdm_lidarr_gave_up_other";
const ARTIST = "Brad Sucks";
const NATURALLY = { mbid: "75947e63-09d5-4652-b6c7-55cebf2b5fee", title: "Naturally" };
const OUT_OF_IT = { mbid: "16f30346-886a-3144-9377-cbfceb32fd34", title: "Out of It" };
const IDK = { mbid: "10e85e9b-0f07-33d4-a927-18a273f86eca", title: "I Don't Know What I'm Doing" };
const LIDARR_ONLY = { downloadSource: "lidarr", primaryFailureFallback: "none" };
const unmonitorReply = loadScenario("monitor-watch-again").exchanges.filter(
    (e) => e.method === "PUT" && e.path === "/api/v1/album/monitor" && (e.request as any).monitored === false
);

let mb: ReplayServer;
let lidarr: LidarrReplay | undefined;
let lidarrModule: typeof import("../lidarr");
let manager: typeof import("../simpleDownloadManager").simpleDownloadManager;
let dispatch: typeof import("../webhookHandlers").dispatchWebhookEvent;
let useLidarr: typeof import("../../__tests__/helpers/lidarrSettings").useLidarr;
let downloadJobs: typeof import("../downloads/jobs");

beforeAll(async () => {
    ({ mb, lidarr: lidarrModule, manager, dispatch, useLidarr } = await setUpPipeline(USER));
    downloadJobs = await import("../downloads/jobs");
    await prisma.user.deleteMany({ where: { id: OTHER_USER } });
    await prisma.user.create({ data: { id: OTHER_USER, username: OTHER_USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterEach(async () => {
    await lidarr?.close();
    lidarr = undefined;
    await downloadJobs.whenIdle();
    await clearDownloads(USER);
    await prisma.downloadJob.deleteMany({ where: { userId: OTHER_USER } });
    await prisma.userDiscoverConfig.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: OTHER_USER } });
    await tearDownPipeline(USER, mb);
});

/** Lidarr as it was in a recorded run, standing at `seq` (its last exchange by default), with Kima pointed at it. */
async function scenario(name: string, settings: Record<string, unknown> = {}, seq?: number): Promise<LidarrScenario> {
    const recorded = loadScenario(name);
    lidarr = await startLidarrReplay(recorded);
    lidarr.answerFrom(unmonitorReply);
    await useLidarr(lidarr.url, { ...LIDARR_ONLY, ...settings });
    await redisClient.del(...[NATURALLY, OUT_OF_IT, IDK].map((a) => `mb:rg:${a.mbid}`));
    lidarr.at(seq ?? Math.max(...recorded.exchanges.map((e) => e.seq)));
    return recorded;
}

const job = (album: { mbid: string; title: string }, data: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, subject: `${ARTIST} - ${album.title}`, type: "album", targetMbid: album.mbid,
            status: "processing", attempts: 1, ...data,
            metadata: { artistName: ARTIST, albumTitle: album.title, downloadType: "library", rootFolderPath: "/music", currentSource: "lidarr", ...metadata },
        },
    });

const row = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });
const meta = (r: { metadata: unknown }) => (r.metadata ?? {}) as Record<string, any>;

const emptySnapshot = (): ReconciliationSnapshot => ({
    queue: new Map(), queueItems: [], completeAlbumIds: new Set(), completeAlbumMbids: new Set(), fetchedAt: new Date(),
});

/** Whether Kima asked Lidarr to stop watching `albumId`. */
const unmonitored = (albumId: number) =>
    lidarr!.asked.some(
        (a) => a.method === "PUT" && a.path === "/api/v1/album/monitor" && (a.body as any)?.albumIds?.includes(albumId) && (a.body as any)?.monitored === false
    );
const queueRemovals = () => lidarr!.asked.filter((a) => a.method === "DELETE" && a.path.startsWith("/api/v1/queue/")).map((a) => a.path);

const NO_RELEASES = () => lidarrModule.lidarrFailureLabel(lidarrModule.AcquisitionErrorType.NO_RELEASES_AVAILABLE);

describe("a search that grabbed nothing", () => {
    const searched = () => job(NATURALLY, { lidarrAlbumId: 283 }, { searchCommandId: 951 });
    const reason = `No releases available for "Naturally" - indexers found no releases`;

    it("fails the job with Lidarr's reason, and Lidarr stops watching the album", async () => {
        await scenario("nothing-found");
        const created = await searched();

        await manager.checkWaitingJobs(emptySnapshot());

        const r = await row(created.id);
        expect(r).toMatchObject({ status: "failed", error: reason });
        expect(meta(r).statusText).toBe(NO_RELEASES());
        expect(meta(r).stopOwed).toBeUndefined();
        expect(unmonitored(283)).toBe(true);
    });

    it("keeps the album watched while another person's active job wants it", async () => {
        await scenario("nothing-found");
        const created = await searched();
        await job(NATURALLY, { userId: OTHER_USER, status: "pending", attempts: 0 }, { pendingSince: new Date().toISOString() });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await row(created.id)).toMatchObject({ status: "failed", error: reason });
        expect(unmonitored(283)).toBe(false);
    });

    it("leaves the job failed and owing the stop when Lidarr will not stop watching the album", async () => {
        await scenario("nothing-found");
        lidarr!.refuse("PUT", "/api/v1/album/monitor");
        const created = await searched();

        await manager.checkWaitingJobs(emptySnapshot());

        const r = await row(created.id);
        expect(r).toMatchObject({ status: "failed", error: reason });
        expect(meta(r).statusText).toBe(NO_RELEASES());
        expect(lidarr!.asked.some((a) => a.method === "PUT" && a.path === "/api/v1/album/monitor")).toBe(true);
        expect(meta(r).stopOwed).toEqual({ reason, remove: false });
    });
});

describe("a finished search on an album Lidarr deleted", () => {
    it("fails the job as not in Lidarr, with the album let go", async () => {
        await scenario("nothing-found");
        lidarr!.answerFrom(deletedAlbumReplies());
        const created = await job(NATURALLY, { lidarrAlbumId: DELETED_ALBUM }, { searchCommandId: 951 });

        await manager.checkWaitingJobs(emptySnapshot());

        const r = await row(created.id);
        expect(r).toMatchObject({ status: "failed" });
        expect(meta(r).statusText).toBe(lidarrModule.lidarrFailureLabel(lidarrModule.AcquisitionErrorType.ALBUM_NOT_FOUND));
        expect(meta(r).stopOwed).toBeUndefined();
        expect(unmonitored(DELETED_ALBUM)).toBe(true);
    });
});

describe("no grab within the wait after a search", () => {
    it("fails the job saying nothing was grabbed, and Lidarr stops watching the album", async () => {
        await scenario("junk-removed");
        const created = await job(OUT_OF_IT, { lidarrAlbumId: 265 }, {
            searchFinishedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
        });

        await manager.checkWaitingJobs(emptySnapshot());

        const r = await row(created.id);
        expect(r).toMatchObject({ status: "failed", error: "Lidarr's search grabbed nothing" });
        expect(meta(r).statusText).toBe(NO_RELEASES());
        expect(unmonitored(265)).toBe(true);
    });
});

describe("no grab within the wait, another job having completed the same album", () => {
    // Recorded `junk-removed` reads: album 265 has no tracks (seq 2430); album 267 has every track (seq 2418).
    const GUESS_WHO = { mbid: "d0484284-1ee7-4157-951a-50f003cbcfb4", title: "Guess Who’s a Mess" };
    const waiting = async (albumId: number, album = OUT_OF_IT) => {
        const created = await job(album, { lidarrAlbumId: albumId }, {
            searchFinishedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
        });
        await job(album, { userId: OTHER_USER, status: "completed", completedAt: new Date(), attempts: 0 }, { currentSource: "soulseek" });
        return created;
    };
    const owed = (albumId: number) => prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: albumId } });

    afterEach(async () => {
        jest.restoreAllMocks();
        await prisma.lidarrReleaseOwed.deleteMany({ where: { lidarrAlbumId: { in: [265, 266, 267, 283] } } });
    });

    it("completes the job and lets go of its album while Lidarr lacks tracks of it", async () => {
        await scenario("junk-removed");
        const created = await waiting(265);

        await manager.checkWaitingJobs(emptySnapshot());

        const r = await row(created.id);
        expect(r.status).toBe("completed");
        expect(meta(r).mergedWithJob).toBeDefined();
        expect(unmonitored(265)).toBe(true);
        expect(await owed(265)).toBe(0);
    });

    it("completes the job and leaves its album watched when Lidarr holds every track", async () => {
        await scenario("junk-removed");
        const created = await waiting(267, GUESS_WHO);

        await manager.checkWaitingJobs(emptySnapshot());

        expect((await row(created.id)).status).toBe("completed");
        expect(unmonitored(267)).toBe(false);
        expect(await owed(267)).toBe(0);
    });

    it("drops the owed release and keeps the album watched while another job wants it again", async () => {
        await scenario("junk-removed");
        const created = await waiting(265);
        await job(OUT_OF_IT, { userId: OTHER_USER, status: "pending", attempts: 0 }, { pendingSince: new Date().toISOString() });

        await manager.checkWaitingJobs(emptySnapshot());

        expect((await row(created.id)).status).toBe("completed");
        expect(unmonitored(265)).toBe(false);
        expect(await owed(265)).toBe(0);
    });

    it("lets go of its album when Lidarr's read of it fails", async () => {
        await scenario("junk-removed");
        lidarr!.refuse("GET", "/api/v1/album/265");
        const created = await waiting(265);

        await manager.checkWaitingJobs(emptySnapshot());

        expect((await row(created.id)).status).toBe("completed");
        expect(unmonitored(265)).toBe(true);
    });

    it("owes the release when Lidarr refuses to let go of the album", async () => {
        await scenario("junk-removed");
        lidarr!.refuse("PUT", "/api/v1/album/monitor");
        const created = await waiting(265);

        await manager.checkWaitingJobs(emptySnapshot());

        expect((await row(created.id)).status).toBe("completed");
        expect(await owed(265)).toBe(1);
    });

    it("keeps the release owed when a fault stops the payment right after the job is completed", async () => {
        await scenario("junk-removed");
        jest.spyOn(manager as any, "payReleases").mockRejectedValue(new Error("process stopped"));
        const created = await waiting(265);

        await manager.checkWaitingJobs(emptySnapshot());

        expect((await row(created.id)).status).toBe("completed");
        expect(await owed(265)).toBe(1);
        expect(unmonitored(265)).toBe(false);
    });

    it("settles nothing when the release cannot be owed, and the other waiting jobs still run", async () => {
        await scenario("junk-removed");
        jest.spyOn(manager as any, "recordReleases").mockRejectedValueOnce(new Error("could not write"));
        const first = await waiting(265);
        const second = await waiting(267, GUESS_WHO);

        await manager.checkWaitingJobs(emptySnapshot());

        expect((await row(first.id)).status).toBe("processing");
        expect((await row(second.id)).status).toBe("completed");
        expect(await owed(265)).toBe(0);
    });

    describe("when Lidarr's read of an album gets no answer", () => {
        const FOUR = [
            [OUT_OF_IT, 265],
            [NATURALLY, 283],
            [IDK, 266],
            [GUESS_WHO, 267],
        ] as const;
        let wholeReads: jest.SpyInstance;
        let release: () => void;
        let timeout: number;

        beforeEach(() => {
            timeout = (lidarrModule.lidarrService as any).API_TIMEOUT_DEFAULT;
            (lidarrModule.lidarrService as any).API_TIMEOUT_DEFAULT = 400;
            wholeReads = jest.spyOn(lidarrModule.lidarrService, "albumWhole");
        });
        afterEach(() => {
            release?.();
            (lidarrModule.lidarrService as any).API_TIMEOUT_DEFAULT = timeout;
            lidarrModule.lidarrService.reinitialize();
        });

        const hangingLidarr = async () => {
            await scenario("junk-removed");
            const held = new Promise<void>((resolve) => (release = resolve));
            lidarr!.whileAsked("GET", "/api/v1/album/", () => held);
        };

        it("reads once in the cycle: that job is completed with its album owed, and the jobs after it are left for the next", async () => {
            await hangingLidarr();
            const created = [];
            for (const [album, albumId] of FOUR) created.push(await waiting(albumId, album));
            const before = await Promise.all(created.slice(1).map((c) => row(c.id)));

            await manager.checkWaitingJobs(emptySnapshot());

            expect(wholeReads).toHaveBeenCalledTimes(1);
            expect((await row(created[0].id)).status).toBe("completed");
            expect(await owed(265)).toBe(1);
            expect(unmonitored(265)).toBe(false);
            for (const [i, job] of created.slice(1).entries()) {
                const after = await row(job.id);
                expect({ status: after.status, metadata: after.metadata }).toEqual({
                    status: before[i].status, metadata: before[i].metadata,
                });
            }
        });

        it("completes the jobs after it the next cycle, once Lidarr answers", async () => {
            await hangingLidarr();
            const created = [await waiting(265, OUT_OF_IT), await waiting(267, GUESS_WHO)];
            await manager.checkWaitingJobs(emptySnapshot());
            expect((await row(created[1].id)).status).toBe("processing");

            release();
            await manager.checkWaitingJobs(emptySnapshot());

            expect((await row(created[1].id)).status).toBe("completed");
            expect(wholeReads).toHaveBeenCalledTimes(2);
        });

        it("keeps reading after one read Lidarr answered with an error", async () => {
            await scenario("junk-removed");
            lidarr!.refuse("GET", "/api/v1/album/265");
            const lacking = await waiting(265);
            const whole = await waiting(267, GUESS_WHO);

            await manager.checkWaitingJobs(emptySnapshot());

            expect(wholeReads).toHaveBeenCalledTimes(2);
            expect((await row(lacking.id)).status).toBe("completed");
            expect(unmonitored(265)).toBe(true);
            expect((await row(whole.id)).status).toBe("completed");
            expect(unmonitored(267)).toBe(false);
        });
    });
});

describe("a download Lidarr removed without importing", () => {
    it("fails the job, takes the download out of Lidarr's queue if it still lists it, and stops watching the album", async () => {
        // Lidarr's queue as Kima read it just before it cancelled this download: still listed (queue item 1154813163).
        const recorded = await scenario("stalled-then-cancelled", {}, 2860);
        const listed = (recorded.exchanges.find((e) => e.seq === 2858)!.response as any).records[0];
        const created = await job(OUT_OF_IT, { lidarrAlbumId: listed.albumId, lidarrRef: listed.downloadId });

        for (let cycle = 0; cycle < 3; cycle++) await manager.syncWithLidarrQueue(emptySnapshot());

        const r = await row(created.id);
        expect(r).toMatchObject({ status: "failed", error: "Lidarr removed the download without importing it" });
        expect(meta(r).statusText).toBe("Removed in Lidarr");
        expect(meta(r).stopOwed).toBeUndefined();
        expect(queueRemovals()).toEqual([`/api/v1/queue/${listed.id}?removeFromClient=true&blocklist=false&skipRedownload=true`]);
        expect(unmonitored(listed.albumId)).toBe(true);
    });
});

describe("a release Lidarr imported as another album, with junk left to the user's setup", () => {
    it("fails the job saying no tracks of it came, and Lidarr stops watching the album but keeps the download", async () => {
        const recorded = loadScenario("junk-removed");
        const markedFailed = recorded.exchanges.find((e) => e.method === "POST" && e.path.startsWith("/api/v1/history/failed/"))!;
        const watcher = recorded.exchanges.find((e) => e.path.startsWith("/api/v1/queue") || e.path.startsWith("/api/v1/history"))!;
        await scenario("junk-removed", { lidarrRemoveJunk: false });
        lidarr!.replay(watcher.seq - 1);
        const created = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: `${ARTIST} - ${OUT_OF_IT.title}`, type: "album", targetMbid: OUT_OF_IT.mbid, status: "pending",
                metadata: { artistName: ARTIST, albumTitle: OUT_OF_IT.title, downloadType: "library", rootFolderPath: "/music" },
            },
        });
        await manager.startDownload(created.id, ARTIST, OUT_OF_IT.title, OUT_OF_IT.mbid);
        const [asOther, asOwn] = recorded.webhooks.filter((w) => w.eventType === "Download");

        await dispatch("Grab", recorded.webhooks.find((w) => w.eventType === "Grab")!.payload);
        lidarr!.at(markedFailed.seq);
        await dispatch("Download", asOther.payload);
        const albumId = (await row(created.id)).lidarrAlbumId!;
        const before = lidarr!.asked.length;
        await dispatch("Download", asOwn.payload);

        const r = await row(created.id);
        expect(r).toMatchObject({ status: "failed", error: `Lidarr found no tracks of "Out of It" in the download`, lidarrRef: null });
        expect(meta(r).stopOwed).toBeUndefined();
        expect(meta(r).previousDownloadIds).toContain(asOwn.payload.downloadId);
        expect(unmonitored(albumId)).toBe(true);
        // Junk is left to the person's own setup: Kima never looks for the download in Lidarr's queue to remove it.
        expect(lidarr!.asked.slice(before).filter((a) => a.path.startsWith("/api/v1/queue"))).toEqual([]);
    });

    it("leaves a job Soulseek took after the import was read running on Soulseek, and Lidarr's album watched", async () => {
        const recorded = loadScenario("junk-removed");
        const markedFailed = recorded.exchanges.find((e) => e.method === "POST" && e.path.startsWith("/api/v1/history/failed/"))!;
        const watcher = recorded.exchanges.find((e) => e.path.startsWith("/api/v1/queue") || e.path.startsWith("/api/v1/history"))!;
        await scenario("junk-removed", { lidarrRemoveJunk: false });
        lidarr!.replay(watcher.seq - 1);
        const created = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: `${ARTIST} - ${OUT_OF_IT.title}`, type: "album", targetMbid: OUT_OF_IT.mbid, status: "pending",
                metadata: { artistName: ARTIST, albumTitle: OUT_OF_IT.title, downloadType: "library", rootFolderPath: "/music" },
            },
        });
        await manager.startDownload(created.id, ARTIST, OUT_OF_IT.title, OUT_OF_IT.mbid);
        const [asOther, asOwn] = recorded.webhooks.filter((w) => w.eventType === "Download");
        await dispatch("Grab", recorded.webhooks.find((w) => w.eventType === "Grab")!.payload);
        lidarr!.at(markedFailed.seq);
        await dispatch("Download", asOther.payload);
        const albumId = (await row(created.id)).lidarrAlbumId!;
        // Soulseek takes the job (`fallBack`) after the import event reads it, before the give-up rereads it.
        const release = downloadJobs.releaseDownload;
        const taken = jest.spyOn(downloadJobs, "releaseDownload").mockImplementationOnce(async (...args) => {
            const released = await release(...args);
            await downloadJobs.fallBack([{ id: created.id }], { reason: "x" }, prisma);
            return released;
        });
        try {
            await dispatch("Download", asOwn.payload);
        } finally {
            taken.mockRestore();
        }

        const r = await row(created.id);
        expect(r).toMatchObject({ status: "processing", error: null });
        expect(meta(r)).toMatchObject({ currentSource: "soulseek", lidarrGaveUp: { reason: "x" } });
        expect(meta(r).stopOwed).toBeUndefined();
        expect(unmonitored(albumId)).toBe(false);
    });
});

describe("a bundle whose one album is at its retry limit while the other retries", () => {
    const run = loadScenario("bundle");
    const [grab] = run.webhooks;
    const seqOf = (method: string, path: string) => run.exchanges.find((e) => e.method === method && e.path === path)!.seq;

    it("fails the album at its limit and stops watching it, leaving the other album's job and its watch alone", async () => {
        await scenario("bundle", {}, seqOf("POST", "/api/v1/release"));
        lidarr!.replay(seqOf("POST", "/api/v1/release"));
        const idkJob = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: `${ARTIST} - ${IDK.title}`, type: "album", targetMbid: IDK.mbid, status: "pending",
                metadata: { artistName: ARTIST, albumTitle: IDK.title, downloadType: "library", rootFolderPath: "/music" },
            },
        });
        await manager.startDownload(idkJob.id, ARTIST, IDK.title, IDK.mbid);
        const gwamAlbum = grab.payload.albums.find((a: any) => a.title !== IDK.title);
        const gwam = await job({ mbid: gwamAlbum.mbId, title: gwamAlbum.title }, { lidarrAlbumId: gwamAlbum.id });
        await dispatch("Grab", grab.payload);
        lidarr!.at(Math.max(...run.exchanges.map((e) => e.seq)));
        // The user allows two releases; "I Don't Know What I'm Doing" has had both, "Guess Who's a Mess" one.
        await prisma.userDiscoverConfig.upsert({
            where: { userId: USER }, create: { userId: USER, maxRetryAttempts: 2 }, update: { maxRetryAttempts: 2 },
        });
        await prisma.downloadJob.update({ where: { id: idkJob.id }, data: { attempts: 2 } });
        const idkAlbumId = (await row(idkJob.id)).lidarrAlbumId!;
        const before = lidarr!.asked.length;

        const answer = await manager.onImportFailed(grab.payload.downloadId, "Download failed");

        expect(answer.retryingJobs).toEqual([{ id: gwam.id, lidarrAlbumId: gwamAlbum.id }]);
        const r = await row(idkJob.id);
        expect(r).toMatchObject({ status: "failed", error: "Every release failed: Download failed" });
        expect(meta(r).stopOwed).toBeUndefined();
        expect(await row(gwam.id)).toMatchObject({ status: "processing", attempts: 2 });
        expect(unmonitored(idkAlbumId)).toBe(true);
        expect(unmonitored(gwamAlbum.id)).toBe(false);
        const monitorAsks = lidarr!.asked.slice(before).filter((a) => a.path === "/api/v1/album/monitor");
        expect(monitorAsks).toHaveLength(1);
        expect(queueRemovals()).toEqual([]);
    });
});

describe("Lidarr turned off", () => {
    it("fails the downloads held for it, owing no stop", async () => {
        await scenario("nothing-found", { lidarrEnabled: false });
        const held = await job(NATURALLY, { status: "pending", lidarrAlbumId: 283, attempts: 0 }, { waitingForLidarr: true });

        await manager.failHeldDownloads();

        const r = await row(held.id);
        expect(r).toMatchObject({ status: "failed", error: "Lidarr is turned off" });
        expect(meta(r).stopOwed).toBeUndefined();
        expect(lidarr!.asked).toEqual([]);
    });
});
