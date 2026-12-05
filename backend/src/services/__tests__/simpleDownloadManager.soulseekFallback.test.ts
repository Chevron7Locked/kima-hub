/**
 * With Soulseek as the fallback, an album Lidarr cannot deliver goes on to Soulseek on the same job: when Lidarr cannot
 * be reached, and at each exit where Lidarr gave up after taking the album. Lidarr's side is replayed from recorded
 * runs on the real test database; Soulseek and the album's track list are stubbed.
 */

import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { loadScenario, startLidarrReplay, type LidarrReplay, type LidarrScenario } from "../../__tests__/helpers/lidarrReplay";
import type { ReplayServer } from "../../__tests__/helpers/replayServer";
import { clearDownloads, setUpPipeline, tearDownPipeline } from "./helpers/lidarrPipeline";
import type { ReconciliationSnapshot } from "../lidarr";

jest.setTimeout(90_000);

const USER = "sdm_fallback_user";
const ARTIST = "Brad Sucks";
const OUT_OF_IT = { mbid: "16f30346-886a-3144-9377-cbfceb32fd34", title: "Out of It" };
const NATURALLY = { mbid: "75947e63-09d5-4652-b6c7-55cebf2b5fee", title: "Naturally" };
const FALLBACK = { downloadSource: "lidarr", primaryFailureFallback: "soulseek" };
// The owed releases this file writes, by its albums, so another file's records are never read or deleted here.
const OURS = { mbids: { hasSome: [OUT_OF_IT.mbid, NATURALLY.mbid] } };
const TRACKS = [{ title: "Making Me Nervous", position: 1 }, { title: "Out of It", position: 2 }];

let mb: ReplayServer;
let lidarr: LidarrReplay | undefined;
let manager: typeof import("../simpleDownloadManager").simpleDownloadManager;
let dispatch: typeof import("../webhookHandlers").dispatchWebhookEvent;
let sweep: typeof import("../lidarrFailures").sweepFailedDownloads;
let lidarrService: typeof import("../lidarr").lidarrService;
let useLidarr: typeof import("../../__tests__/helpers/lidarrSettings").useLidarr;
let downloadJobs: typeof import("../downloads/jobs");
let soulseekDownload: jest.SpyInstance;

beforeAll(async () => {
    let lidarrModule: typeof import("../lidarr");
    ({ mb, lidarr: lidarrModule, manager, dispatch, sweep, useLidarr } = await setUpPipeline(USER));
    ({ lidarrService } = lidarrModule);
    downloadJobs = await import("../downloads/jobs");
    (await import("../downloads/owners")).connectJobOwners();
    const { soulseekService } = await import("../soulseek");
    const { musicBrainzService } = await import("../musicbrainz");
    jest.spyOn(soulseekService, "isSetUp").mockResolvedValue(true);
    soulseekDownload = jest.spyOn(soulseekService, "searchAndDownloadAlbum");
    jest.spyOn(musicBrainzService, "getAlbumCatalogue").mockResolvedValue({
        kind: "answered",
        value: { recordings: TRACKS } as any,
        evidence: {},
    });
});

beforeEach(() => {
    soulseekDownload.mockReset().mockResolvedValue({ successful: TRACKS.length, failed: 0, files: ["a.flac", "b.flac"] } as any);
});

afterEach(async () => {
    await lidarr?.close();
    lidarr = undefined;
    await redisClient.del(`mb:rg:${OUT_OF_IT.mbid}`, `mb:rg:${NATURALLY.mbid}`);
    await downloadJobs.whenIdle();
    await clearDownloads(USER);
    await prisma.lidarrReleaseOwed.deleteMany({ where: OURS });
});

afterAll(async () => {
    await prisma.systemSettings.update({
        where: { id: "default" },
        data: { downloadSource: "soulseek", primaryFailureFallback: "none" },
    });
    jest.restoreAllMocks();
    await tearDownPipeline(USER, mb);
});

/** Lidarr as it was in a recorded run, with Kima pointed at it and the given sources. */
async function scenario(name: string, settings: Record<string, unknown> = FALLBACK): Promise<LidarrScenario> {
    const recorded = loadScenario(name);
    lidarr = await startLidarrReplay(recorded);
    await useLidarr(lidarr.url, settings);
    lidarr.at(Math.max(...recorded.exchanges.map((e) => e.seq)));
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

/** The job once it has settled, waiting for the detached Soulseek attempt. */
async function settled(id: string) {
    for (let i = 0; i < 200; i++) {
        const r = await row(id);
        if (downloadJobs.isSettled(r.status)) {
            await downloadJobs.whenIdle();
            return r;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`job ${id} never settled`);
}

const emptySnapshot = (): ReconciliationSnapshot => ({
    queue: new Map(), queueItems: [], completeAlbumIds: new Set(), completeAlbumMbids: new Set(), fetchedAt: new Date(),
});

const unmonitored = (albumId: number) =>
    lidarr!.asked.some((a) => a.method === "PUT" && a.path === "/api/v1/album/monitor" && (a.body as any)?.albumIds?.includes(albumId) && (a.body as any)?.monitored === false);

/** A download Lidarr removed from its queue without importing, missing for the three cycles that end it. */
async function removedInLidarr(id: string) {
    for (let cycle = 0; cycle < 3; cycle++) await manager.syncWithLidarrQueue(emptySnapshot());
    return settled(id);
}

describe("an exit where Lidarr gave up, with Soulseek as fallback", () => {
    it("a download Lidarr removed without importing goes on to Soulseek on the same job, and Lidarr stops watching the album", async () => {
        await scenario("junk-removed");
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: 999_999, lidarrRef: "DL-GONE" });

        const r = await removedInLidarr(gone.id);

        expect(r).toMatchObject({ status: "completed", error: null });
        expect(soulseekDownload).toHaveBeenCalledWith(ARTIST, OUT_OF_IT.title, TRACKS, expect.any(String), expect.anything());
        expect((r.metadata as any).currentSource).toBe("soulseek");
        expect(unmonitored(999_999)).toBe(true);
        expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(1);
    });

    it("Lidarr stops watching the album when the other job wanting it is already Soulseek's", async () => {
        await scenario("junk-removed");
        const other = `${USER}_other`;
        await prisma.user.upsert({
            where: { id: other }, update: {},
            create: { id: other, username: other, passwordHash: "x", role: "user", tokenVersion: 0 },
        });
        try {
            await job(OUT_OF_IT, { userId: other, lidarrAlbumId: 999_999 }, {
                currentSource: "soulseek", soulseekAttempts: 1, lidarrGaveUp: { reason: "x" },
            });
            const gone = await job(OUT_OF_IT, { lidarrAlbumId: 999_999, lidarrRef: "DL-GONE" });

            await removedInLidarr(gone.id);

            expect(unmonitored(999_999)).toBe(true);
        } finally {
            await prisma.downloadJob.deleteMany({ where: { userId: other } });
            await prisma.user.deleteMany({ where: { id: other } });
        }
    });

    it("Lidarr reporting a failed download again does not search again for an album Soulseek carried on", async () => {
        await scenario("junk-removed");
        const carried = await job(OUT_OF_IT, { lidarrAlbumId: 999_999 }, {
            currentSource: "soulseek", soulseekAttempts: 1, lidarrGaveUp: { reason: "x" }, previousDownloadIds: ["DL-1"],
        });

        const answer = await manager.onImportFailed("DL-1", "Download failed", OUT_OF_IT.mbid);

        expect(answer).toEqual({ searchAgain: false, retryingAlbumIds: [] });
        expect(await row(carried.id)).toMatchObject({ status: "processing", attempts: 1 });
    });

    it("a search that grabbed nothing goes on to Soulseek", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: 283 }, { searchCommandId: 951 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await settled(searched.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
        expect(unmonitored(283)).toBe(true);
    });

    it("an album Lidarr will not stop watching is owed, and the next stuck-work pass lets it go, leaving Soulseek's job running", async () => {
        await scenario("nothing-found");
        const soulseek: { finish?: () => void } = {};
        soulseekDownload.mockReset().mockImplementation(() => new Promise((resolve) => {
            soulseek.finish = () => resolve({ successful: TRACKS.length, failed: 0, files: ["a.flac", "b.flac"] });
        }));
        lidarr!.refuse("PUT", "/api/v1/album/monitor");
        const searched = await job(NATURALLY, { lidarrAlbumId: 283 }, { searchCommandId: 951 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await prisma.lidarrReleaseOwed.findMany({ where: OURS })).toEqual([
            expect.objectContaining({ lidarrAlbumId: 283, lidarrRef: null, mbids: [NATURALLY.mbid] }),
        ]);
        while (!soulseek.finish) await new Promise((resolve) => setTimeout(resolve, 25));
        // This recording holds no unmonitor answer, so the retry's is stubbed.
        const letGo = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        const { queueCleaner } = await import("../../jobs/queueCleaner");
        // Past the minute a record waits before the stuck-work check pays it.
        await prisma.lidarrReleaseOwed.updateMany({ where: OURS, data: { createdAt: new Date(Date.now() - 120_000) } });

        await queueCleaner.recoverStuckWork();

        expect(letGo).toHaveBeenCalledWith(283);
        letGo.mockRestore();
        expect(await prisma.lidarrReleaseOwed.count({ where: OURS })).toBe(0);
        expect(await row(searched.id)).toMatchObject({ status: "processing", metadata: expect.objectContaining({ currentSource: "soulseek" }) });
        soulseek.finish();
        expect(await settled(searched.id)).toMatchObject({ status: "completed" });
    });

    it("leaves a job with Lidarr when what Lidarr holds of it cannot be owed", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: 283 }, { searchCommandId: 951 });
        const transaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
        const record = jest.fn(() => Promise.reject(new Error("could not extend file")));
        const noRecords = (tx: any) => new Proxy(tx, {
            get: (target, key) => key === "lidarrReleaseOwed" ? { createManyAndReturn: record } : target[key],
        });
        const transactions = jest.spyOn(prisma, "$transaction").mockImplementation(((run: unknown, options: unknown) =>
            typeof run === "function" ? transaction((tx: any) => run(noRecords(tx)), options) : transaction(run, options)) as any);
        try {
            await manager.checkWaitingJobs(emptySnapshot());
        } finally {
            transactions.mockRestore();
        }

        expect(record).toHaveBeenCalled();
        expect(soulseekDownload).not.toHaveBeenCalled();
        expect(await row(searched.id)).toMatchObject({
            lidarrAlbumId: 283,
            metadata: expect.not.objectContaining({ currentSource: "soulseek" }),
        });
    });

    it("owes the download of a grab that landed after the cycle read the job, and leaves Lidarr's queue a minute to list it", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: 283 }, { searchCommandId: 951 });
        lidarr!.whileAsked("GET", "/api/v1/command/951", async () => {
            const grabbed = { downloadId: "GRAB-LATE", lidarrAlbumId: 283, albumMbid: NATURALLY.mbid, bundle: false };
            expect(await downloadJobs.grab([searched], grabbed)).toHaveLength(1);
        });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await prisma.lidarrReleaseOwed.findMany({ where: OURS })).toEqual([
            expect.objectContaining({ lidarrRef: "GRAB-LATE", lidarrAlbumId: 283, mbids: [NATURALLY.mbid] }),
        ]);
        // Not yet in the queue would count as let go: the stuck-work check asks once the minute is up.
        expect(lidarr!.asked.some((a) => a.path.startsWith("/api/v1/queue"))).toBe(false);
        expect(await settled(searched.id)).toMatchObject({ status: "completed", lidarrRef: null });
    });

    it("no grab in the wait after Lidarr's last search goes on to Soulseek", async () => {
        await scenario("junk-removed");
        const longAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const waiting = await job(OUT_OF_IT, { lidarrAlbumId: 999_998 }, { searchFinishedAt: longAgo });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await settled(waiting.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
    });

    it("every release failing at the retry limit goes on to Soulseek once Lidarr removed the junk", async () => {
        const recorded = await scenario("junk-at-limit");
        await prisma.userDiscoverConfig.upsert({
            where: { userId: USER }, create: { userId: USER, maxRetryAttempts: 1 }, update: { maxRetryAttempts: 1 },
        });
        try {
            const watcher = recorded.exchanges.find((e) => e.path.startsWith("/api/v1/queue") || e.path.startsWith("/api/v1/history"))!;
            lidarr!.replay(watcher.seq - 1);
            const requested = await job(OUT_OF_IT, { status: "pending", attempts: 0 });
            await manager.startDownload(requested.id, ARTIST, OUT_OF_IT.title, OUT_OF_IT.mbid);
            await dispatch("Grab", recorded.webhooks.find((w) => w.eventType === "Grab")!.payload);

            lidarr!.at(Math.max(...recorded.exchanges.map((e) => e.seq)));
            await sweep(await lidarrService.getReconciliationSnapshot());

            const r = await settled(requested.id);
            expect(r).toMatchObject({ status: "completed", error: null });
            expect(soulseekDownload).toHaveBeenCalledTimes(1);
            expect(lidarr!.asked.some((a) => a.method === "DELETE" && /blocklist=true&skipRedownload=true$/.test(a.path))).toBe(true);
        } finally {
            await prisma.userDiscoverConfig.deleteMany({ where: { userId: USER } });
        }
    });

    it("a release with none of the album's songs goes on to Soulseek when Kima leaves junk to the user's setup", async () => {
        const recorded = await scenario("junk-removed", { ...FALLBACK, lidarrRemoveJunk: false });
        const watcher = recorded.exchanges.find((e) => e.path.startsWith("/api/v1/queue") || e.path.startsWith("/api/v1/history"))!;
        lidarr!.replay(watcher.seq - 1);
        const requested = await job(OUT_OF_IT, { status: "pending", attempts: 0 });
        await manager.startDownload(requested.id, ARTIST, OUT_OF_IT.title, OUT_OF_IT.mbid);
        await dispatch("Grab", recorded.webhooks.find((w) => w.eventType === "Grab")!.payload);
        lidarr!.at(Math.max(...recorded.exchanges.map((e) => e.seq)));
        for (const imported of recorded.webhooks.filter((w) => w.eventType === "Download")) await dispatch("Download", imported.payload);

        expect(await settled(requested.id)).toMatchObject({ status: "completed", error: null });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
        expect(lidarr!.asked.some((a) => a.path.startsWith("/api/v1/history/failed/"))).toBe(false);
    });

    it("jobs of two users Lidarr gave up on together owe the album it still watches in one record", async () => {
        const OTHER = `${USER}_other`;
        await prisma.user.create({ data: { id: OTHER, username: OTHER, passwordHash: "x", role: "user", tokenVersion: 0 } });
        try {
            const recorded = await scenario("junk-removed", { ...FALLBACK, lidarrRemoveJunk: false });
            const watcher = recorded.exchanges.find((e) => e.path.startsWith("/api/v1/queue") || e.path.startsWith("/api/v1/history"))!;
            lidarr!.replay(watcher.seq - 1);
            const requested = await job(OUT_OF_IT, { status: "pending", attempts: 0 });
            const alsoWanted = await job(OUT_OF_IT, { userId: OTHER, status: "pending", attempts: 0 });
            await manager.startDownload(requested.id, ARTIST, OUT_OF_IT.title, OUT_OF_IT.mbid);
            await dispatch("Grab", recorded.webhooks.find((w) => w.eventType === "Grab")!.payload);
            lidarr!.at(Math.max(...recorded.exchanges.map((e) => e.seq)));
            lidarr!.refuse("PUT", "/api/v1/album/monitor");
            for (const imported of recorded.webhooks.filter((w) => w.eventType === "Download")) await dispatch("Download", imported.payload);

            expect(await settled(requested.id)).toMatchObject({ status: "completed" });
            expect(await settled(alsoWanted.id)).toMatchObject({ status: "completed" });
            expect(lidarr!.asked).toContainEqual(expect.objectContaining({ method: "PUT", path: "/api/v1/album/monitor" }));
            expect(await prisma.lidarrReleaseOwed.findMany({ where: OURS })).toEqual([expect.objectContaining({ mbids: [OUT_OF_IT.mbid] })]);
        } finally {
            await prisma.downloadJob.deleteMany({ where: { userId: OTHER } });
            await prisma.user.delete({ where: { id: OTHER } });
        }
    });

    it("an import's album carried on by Soulseek fetches only the songs the import asked for", async () => {
        await scenario("junk-removed");
        const wanted = [{ title: "Out of It" }];
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: 999_999, lidarrRef: "DL-GONE" }, { requestedTracks: wanted });

        await removedInLidarr(gone.id);

        expect(soulseekDownload).toHaveBeenCalledWith(ARTIST, OUT_OF_IT.title, wanted, expect.any(String), expect.anything());
    });

    it("downloads held for Lidarr go to Soulseek when Lidarr is turned off", async () => {
        await scenario("junk-removed");
        const held = await job(OUT_OF_IT, { status: "pending", attempts: 0 }, { waitingForLidarr: true, statusText: "Waiting for Lidarr" });
        await (await import("../../__tests__/helpers/lidarrSettings")).useNoLidarr();

        expect(await manager.failHeldDownloads()).toBe(0);

        expect(await settled(held.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
    });

    it("Soulseek still carries on the held downloads it took when failing the others throws", async () => {
        await scenario("junk-removed");
        const held = { waitingForLidarr: true, statusText: "Waiting for Lidarr" };
        const taken = await job(OUT_OF_IT, { status: "pending", attempts: 0 }, held);
        const tried = await job(NATURALLY, { status: "pending", attempts: 0 }, { ...held, soulseekAttempts: 1 });
        await (await import("../../__tests__/helpers/lidarrSettings")).useNoLidarr();
        const failing = jest.spyOn(downloadJobs, "fail").mockRejectedValueOnce(new Error("could not extend file"));
        try {
            await expect(manager.failHeldDownloads()).rejects.toThrow("could not extend file");
            expect(failing).toHaveBeenCalledWith([expect.objectContaining({ id: tried.id })], "Lidarr is turned off", {});
        } finally {
            failing.mockRestore();
        }

        expect(await settled(taken.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
    });

    it("Soulseek still carries on a job it took when paying what Lidarr held of it throws", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: 283 }, { searchCommandId: 951 });
        const broken = jest.spyOn(lidarrService, "isEnabled").mockRejectedValue(new Error("connection reset"));
        try {
            await manager.checkWaitingJobs(emptySnapshot());
            // Paying is the cycle's one ask whether Lidarr is on.
            expect(broken).toHaveBeenCalledTimes(1);
        } finally {
            broken.mockRestore();
        }

        expect(await settled(searched.id)).toMatchObject({ status: "completed" });
        expect(await prisma.lidarrReleaseOwed.findMany({ where: OURS })).toEqual([expect.objectContaining({ lidarrAlbumId: 283 })]);
    });

    it("fails once with each source's reason when Soulseek fails too", async () => {
        await scenario("junk-removed");
        soulseekDownload.mockResolvedValue({ successful: 0, failed: TRACKS.length, files: [] } as any);
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: 999_999, lidarrRef: "DL-GONE" });

        const r = await removedInLidarr(gone.id);

        expect(r.status).toBe("failed");
        expect(r.error).toBe(
            `Lidarr: Lidarr removed the download without importing it; Soulseek: No tracks found on Soulseek (searched ${TRACKS.length} tracks)`
        );
        expect((r.metadata as any).statusText).toBe("Removed in Lidarr");
        expect(await prisma.notification.count({ where: { userId: USER, type: "download_failed" } })).toBe(1);
    });
});

describe("an exit where Lidarr gave up, with no Soulseek to follow it", () => {
    it("a Soulseek-main job Lidarr took as fallback fails as before, without going back to Soulseek", async () => {
        await scenario("junk-removed", { downloadSource: "soulseek", primaryFailureFallback: "lidarr" });
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: 999_999, lidarrRef: "DL-GONE" }, { soulseekAttempts: 1 });

        const r = await removedInLidarr(gone.id);

        expect(r).toMatchObject({ status: "failed", error: "Lidarr removed the download without importing it" });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a job that already tried Soulseek is not sent back, whatever the order now says", async () => {
        await scenario("junk-removed");
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: 999_999, lidarrRef: "DL-GONE" }, { soulseekAttempts: 1 });

        expect(await removedInLidarr(gone.id)).toMatchObject({ status: "failed" });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("with no fallback the job fails as before", async () => {
        await scenario("junk-removed", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: 999_999, lidarrRef: "DL-GONE" });

        expect(await removedInLidarr(gone.id)).toMatchObject({ status: "failed", error: "Lidarr removed the download without importing it" });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("an album removed from Lidarr, or a cancel, never goes to Soulseek", async () => {
        const recorded = await scenario("album-deleted");
        const deleted = recorded.webhooks.find((w) => w.eventType === "AlbumDelete")!.payload;
        const removed = await job(OUT_OF_IT, { lidarrAlbumId: deleted.album.id, lidarrRef: "DL-A" });
        const cancelled = await job(NATURALLY, { lidarrAlbumId: 283, lidarrRef: "DL-B" });

        await dispatch("AlbumDelete", deleted);
        await manager.cancelJobs([cancelled]);
        await downloadJobs.cancel([cancelled]);

        expect(await settled(removed.id)).toMatchObject({ status: "failed", error: "Album removed from Lidarr" });
        expect(await settled(cancelled.id)).toMatchObject({ status: "failed" });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });
});

describe("an exit where Lidarr gave up, with no Soulseek fallback registered", () => {
    afterEach(async () => {
        (await import("../downloads/owners")).connectJobOwners();
    });

    it("fails with Lidarr's reason and status text, and logs an error", async () => {
        await scenario("junk-removed");
        // Registering a placeholder and removing it leaves no fallback registered.
        manager.onLidarrGaveUp({ soulseekFollows: async () => true, carryOn: async () => undefined })();
        const { logger } = await import("../../utils/logger");
        const logged = jest.spyOn(logger, "error");
        const longAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const waiting = await job(OUT_OF_IT, { lidarrAlbumId: 999_998 }, { searchFinishedAt: longAgo });

        await manager.checkWaitingJobs(emptySnapshot());

        const r = await settled(waiting.id);
        expect(r).toMatchObject({ status: "failed", error: "Lidarr's search grabbed nothing" });
        expect((r.metadata as any).statusText).toBe("No sources available");
        expect(soulseekDownload).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^No Soulseek fallback is registered/));
        logged.mockRestore();
    });
});

describe("a start while Lidarr cannot be reached", () => {
    it("with Soulseek next, leaves the job open for it instead of holding it", async () => {
        await useLidarr("http://127.0.0.1:9", FALLBACK);
        const requested = await job(OUT_OF_IT, { status: "pending", attempts: 0 });

        const result = await manager.startDownload(requested.id, ARTIST, OUT_OF_IT.title, OUT_OF_IT.mbid, false, {
            leaveJobOpen: true,
            soulseekNext: true,
        });

        expect(result).toMatchObject({ success: false });
        const r = await row(requested.id);
        expect(r).toMatchObject({ status: "pending", error: null });
        expect((r.metadata as any).waitingForLidarr).toBeUndefined();
    });
});
