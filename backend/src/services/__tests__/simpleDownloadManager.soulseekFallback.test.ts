/**
 * With Soulseek as the fallback, an album Lidarr cannot deliver goes on to Soulseek on the same job: when Lidarr cannot
 * be reached, and at each exit where Lidarr gave up after taking the album. Lidarr's side is replayed from recorded
 * runs on the real test database, every request answered by a recording (checked after each test); Soulseek and the
 * album's track list are stubbed.
 */

import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { DELETED_ALBUM, deletedAlbumReplies, exchangeKey, loadScenario, startLidarrReplay, type LidarrReplay, type LidarrScenario } from "../../__tests__/helpers/lidarrReplay";
import type { ReplayServer } from "../../__tests__/helpers/replayServer";
import { clearDownloads, setUpPipeline, tearDownPipeline } from "./helpers/lidarrPipeline";
import type { ReconciliationSnapshot } from "../lidarr";

jest.setTimeout(90_000);

const USER = "sdm_fallback_user";
const ARTIST = "Brad Sucks";
// Album ids as Lidarr numbered them in `junk-removed` and `nothing-found`.
const OUT_OF_IT = { mbid: "16f30346-886a-3144-9377-cbfceb32fd34", title: "Out of It", lidarrId: 265 };
const NATURALLY = { mbid: "75947e63-09d5-4652-b6c7-55cebf2b5fee", title: "Naturally", lidarrId: 283 };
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
    await downloadJobs.whenIdle();
    const unrecorded = lidarr?.unrecorded ?? [];
    await lidarr?.close();
    lidarr = undefined;
    await redisClient.del(`mb:rg:${OUT_OF_IT.mbid}`, `mb:rg:${NATURALLY.mbid}`);
    await clearDownloads(USER);
    await prisma.lidarrReleaseOwed.deleteMany({ where: OURS });
    expect(unrecorded).toEqual([]);
});

afterAll(async () => {
    await prisma.systemSettings.update({
        where: { id: "default" },
        data: { downloadSource: "soulseek", primaryFailureFallback: "none" },
    });
    jest.restoreAllMocks();
    await tearDownPipeline(USER, mb);
});

/** Lidarr 3.1.6.5079 as these albums' tests need it: its status, both unmonitors taken, an empty queue, and Naturally
 * read while still watched. */
const ALBUM_LET_GO = loadScenario("album-let-go").exchanges;

/** Lidarr as it was in a recorded run (3.1.0.4875), with Kima pointed at it and the given sources. A request the run
 * never made is answered from `ALBUM_LET_GO`, if it holds one. */
async function scenario(name: string, settings: Record<string, unknown> = FALLBACK): Promise<LidarrScenario> {
    const recorded = loadScenario(name);
    lidarr = await startLidarrReplay(recorded);
    const made = new Set(recorded.exchanges.map((e) => exchangeKey(e.method, e.path)));
    lidarr.answerFrom(ALBUM_LET_GO.filter((e) => !made.has(exchangeKey(e.method, e.path))));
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

const unmonitors = (albumId: number) =>
    lidarr!.asked.filter((a) => a.method === "PUT" && a.path === "/api/v1/album/monitor" && (a.body as any)?.albumIds?.includes(albumId) && (a.body as any)?.monitored === false).length;

/** Lidarr was told to stop watching the album and took it: nothing of it is owed, on the job or apart from it. */
async function expectLetGo(album: { lidarrId: number }, jobId: string) {
    expect(unmonitors(album.lidarrId)).toBeGreaterThan(0);
    expect(await prisma.lidarrReleaseOwed.count({ where: OURS })).toBe(0);
    expect(((await row(jobId)).metadata as any).stopOwed).toBeUndefined();
}

/** A download Lidarr removed from its queue without importing, missing for the three cycles that end it. */
async function removedInLidarr(id: string) {
    for (let cycle = 0; cycle < 3; cycle++) await manager.syncWithLidarrQueue(emptySnapshot());
    return settled(id);
}

describe("an exit where Lidarr gave up, with Soulseek as fallback", () => {
    it("a download Lidarr removed without importing goes on to Soulseek on the same job, and Lidarr stops watching the album", async () => {
        await scenario("junk-removed");
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId, lidarrRef: "DL-GONE" });

        const r = await removedInLidarr(gone.id);

        expect(r).toMatchObject({ status: "completed", error: null });
        expect(soulseekDownload).toHaveBeenCalledWith(ARTIST, OUT_OF_IT.title, TRACKS, expect.any(String), expect.anything(), expect.any(Function));
        expect((r.metadata as any).currentSource).toBe("soulseek");
        await expectLetGo(OUT_OF_IT, gone.id);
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
            await job(OUT_OF_IT, { userId: other, lidarrAlbumId: OUT_OF_IT.lidarrId }, {
                currentSource: "soulseek", soulseekAttempts: 1, lidarrGaveUp: { reason: "x" },
            });
            const gone = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId, lidarrRef: "DL-GONE" });

            await removedInLidarr(gone.id);

            await expectLetGo(OUT_OF_IT, gone.id);
        } finally {
            await prisma.downloadJob.deleteMany({ where: { userId: other } });
            await prisma.user.deleteMany({ where: { id: other } });
        }
    });

    it("Lidarr reporting a failed download again does not search again for an album Soulseek carried on", async () => {
        await scenario("junk-removed");
        const carried = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, {
            currentSource: "soulseek", soulseekAttempts: 1, lidarrGaveUp: { reason: "x" }, previousDownloadIds: ["DL-1"],
        });

        const answer = await manager.onImportFailed("DL-1", "Download failed", OUT_OF_IT.mbid);

        expect(answer).toEqual({ searchAgain: false, retryingJobs: [] });
        expect(await row(carried.id)).toMatchObject({ status: "processing", attempts: 1 });
    });

    it("a search that grabbed nothing goes on to Soulseek", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await settled(searched.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
        await expectLetGo(NATURALLY, searched.id);
    });

    it("a finished search on an album Lidarr deleted goes on to Soulseek, and the cycle checks the next job", async () => {
        await scenario("nothing-found");
        lidarr!.answerFrom(deletedAlbumReplies());
        const deleted = await job(OUT_OF_IT, { lidarrAlbumId: DELETED_ALBUM }, { searchCommandId: 951 });
        const next = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await settled(deleted.id)).toMatchObject({ status: "completed" });
        expect(await settled(next.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(2);
        expect(unmonitors(DELETED_ALBUM)).toBeGreaterThan(0);
        expect(await prisma.lidarrReleaseOwed.count({ where: OURS })).toBe(0);
    });

    it("a search check Lidarr answers with an error leaves that job's search for the next cycle, and the cycle checks the next job", async () => {
        await scenario("nothing-found");
        lidarr!.refuse("GET", `/api/v1/album/${DELETED_ALBUM}`);
        const failing = await job(OUT_OF_IT, { lidarrAlbumId: DELETED_ALBUM }, { searchCommandId: 951 });
        const next = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });

        await expect(manager.checkWaitingJobs(emptySnapshot())).resolves.toBe(0);

        expect(lidarr!.asked.filter((a) => a.method === "GET" && a.path === `/api/v1/album/${DELETED_ALBUM}`)).toHaveLength(1);
        expect(await row(failing.id)).toMatchObject({
            status: "processing",
            lidarrAlbumId: DELETED_ALBUM,
            metadata: expect.objectContaining({ searchCommandId: 951 }),
        });
        expect(await settled(next.id)).toMatchObject({ status: "completed" });
    });

    it("a search status Lidarr answers with an error leaves that job's search for the next cycle, and the cycle checks the next job", async () => {
        await scenario("nothing-found");
        lidarr!.refuse("GET", "/api/v1/command/952");
        const failing = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { searchCommandId: 952 });
        const next = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });

        await expect(manager.checkWaitingJobs(emptySnapshot())).resolves.toBe(0);

        expect(lidarr!.asked.filter((a) => a.path === "/api/v1/command/952")).toHaveLength(1);
        expect(await row(failing.id)).toMatchObject({ status: "processing", metadata: expect.objectContaining({ searchCommandId: 952 }) });
        expect(await settled(next.id)).toMatchObject({ status: "completed" });
    });

    const MINUTE = 60 * 1000;
    const failingRun = (commandId: number, sinceAgo: number, lastAgo: number) => ({
        searchCheckFailing: { commandId, since: Date.now() - sinceAgo, lastAt: Date.now() - lastAgo },
    });
    const failingOf = async (id: string) => ((await row(id)).metadata as any).searchCheckFailing;

    it("a search check that keeps failing past the grab wait gives up on Lidarr and goes on to Soulseek", async () => {
        await scenario("nothing-found");
        lidarr!.refuse("GET", "/api/v1/command/952");
        const failing = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 952 });

        await manager.checkWaitingJobs(emptySnapshot());
        const first = await failingOf(failing.id);
        expect(await row(failing.id)).toMatchObject({ status: "processing", metadata: expect.objectContaining({ searchCommandId: 952 }) });
        expect(first).toMatchObject({ commandId: 952, since: expect.any(Number), lastAt: expect.any(Number) });

        await manager.checkWaitingJobs(emptySnapshot());
        expect((await failingOf(failing.id)).since).toBe(first.since);

        await downloadJobs.mergeMetadata(failing.id, failingRun(952, 16 * MINUTE, 2 * MINUTE));
        await manager.checkWaitingJobs(emptySnapshot());

        expect(lidarr!.asked.filter((a) => a.path === "/api/v1/command/952")).toHaveLength(3);
        expect(await settled(failing.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
        await expectLetGo(NATURALLY, failing.id);
    });

    it.each([
        ["faults stopped for longer than a few cycles", 952, 12 * MINUTE],
        ["the faults were of an earlier search", 951, 2 * MINUTE],
    ])("a search check failing again after %s starts its grab wait afresh", async (_, commandId, lastAgo) => {
        await scenario("nothing-found");
        lidarr!.refuse("GET", "/api/v1/command/952");
        const failing = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, {
            searchCommandId: 952, ...failingRun(commandId, 20 * MINUTE, lastAgo),
        });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await row(failing.id)).toMatchObject({ status: "processing", metadata: expect.objectContaining({ searchCommandId: 952 }) });
        const run = await failingOf(failing.id);
        expect(run.commandId).toBe(952);
        expect(Date.now() - run.since).toBeLessThan(MINUTE);
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a search check that failed and then answers is not given up on for the earlier failure", async () => {
        await scenario("complete");
        const recovered = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, {
            searchCommandId: 867, ...failingRun(867, 16 * MINUTE, MINUTE),
        });

        await manager.checkWaitingJobs(emptySnapshot());

        const after = await row(recovered.id);
        expect(after.status).toBe("processing");
        expect(after.metadata).toEqual(expect.objectContaining({ searchFinishedAt: expect.any(String) }));
        expect(after.metadata).not.toHaveProperty("searchCheckFailing");
        expect(after.metadata).not.toHaveProperty("searchCommandId");
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a search Lidarr says is still running clears the record of earlier failed checks", async () => {
        const recorded = await scenario("complete");
        const firstReply = Math.min(...recorded.exchanges.filter((e) => e.path === "/api/v1/command/867").map((e) => e.seq));
        lidarr!.at(firstReply);
        const running = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, {
            searchCommandId: 867, ...failingRun(867, 16 * MINUTE, MINUTE),
        });

        await manager.checkWaitingJobs(emptySnapshot());

        const after = await row(running.id);
        expect(after.metadata).toEqual(expect.objectContaining({ searchCommandId: 867 }));
        expect(after.metadata).not.toHaveProperty("searchCheckFailing");
        expect(after.metadata).not.toHaveProperty("searchFinishedAt");
    });

    // The replay at the first reply of search 951: Lidarr lists it as started.
    const stillSearching = async () => {
        const recorded = await scenario("nothing-found");
        lidarr!.at(Math.min(...recorded.exchanges.filter((e) => e.path === "/api/v1/command/951").map((e) => e.seq)));
    };
    const startedAgo = (ms: number) => ({ searchCommandId: 951, searchStartedAt: new Date(Date.now() - ms).toISOString() });

    it("a search still running after the grab wait gives up on Lidarr and goes on to Soulseek", async () => {
        await stillSearching();
        const stuck = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, startedAgo(16 * MINUTE));

        await manager.checkWaitingJobs(emptySnapshot());

        const r = await settled(stuck.id);
        expect(r).toMatchObject({ status: "completed" });
        expect((r.metadata as any).lidarrGaveUp).toEqual({
            reason: "Lidarr's search never finished: still queued or running 15 minutes after it started",
            statusText: "Search stuck in Lidarr",
        });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
        expect(r.metadata).not.toHaveProperty("searchStartedAt");
        await expectLetGo(NATURALLY, stuck.id);
    });

    it("a search running under the grab wait is left", async () => {
        await stillSearching();
        const started = startedAgo(14 * MINUTE);
        const waiting = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, started);

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await row(waiting.id)).toMatchObject({ status: "processing", metadata: expect.objectContaining(started) });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a search with no start time on its row counts from its first check, not from the row's age", async () => {
        await stillSearching();
        const old = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId, createdAt: new Date(Date.now() - 3 * 60 * MINUTE) }, {
            searchCommandId: 951, startedAt: new Date(Date.now() - 3 * 60 * MINUTE).toISOString(),
        });

        await manager.checkWaitingJobs(emptySnapshot());

        const first = await row(old.id);
        expect(first.status).toBe("processing");
        const stamped = Date.parse((first.metadata as any).searchStartedAt);
        expect(Date.now() - stamped).toBeLessThan(MINUTE);
        expect(soulseekDownload).not.toHaveBeenCalled();

        await downloadJobs.mergeMetadata(old.id, { searchStartedAt: new Date(Date.now() - 16 * MINUTE).toISOString() });
        await manager.checkWaitingJobs(emptySnapshot());

        expect(await settled(old.id)).toMatchObject({ status: "completed" });
    });

    it("a search that finished forgets when it started", async () => {
        await scenario("complete");
        const done = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { ...startedAgo(MINUTE), searchCommandId: 867 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect((await row(done.id)).metadata).not.toHaveProperty("searchStartedAt");
    });

    it("an album Lidarr will not stop watching is owed, and the next stuck-work pass lets it go, leaving Soulseek's job running", async () => {
        await scenario("nothing-found");
        const soulseek: { finish?: () => void } = {};
        soulseekDownload.mockReset().mockImplementation(() => new Promise((resolve) => {
            soulseek.finish = () => resolve({ successful: TRACKS.length, failed: 0, files: ["a.flac", "b.flac"] });
        }));
        lidarr!.refuse("PUT", "/api/v1/album/monitor");
        // From the refused unmonitor on, the album reads as Lidarr 3.1.6.5079 held it: still there and watched.
        const albumRead = `/api/v1/album/${NATURALLY.lidarrId}`;
        const stillWatched = ALBUM_LET_GO.filter((e) => e.method === "GET" && e.path === albumRead);
        let readsStillWatched = false;
        lidarr!.whileAsked("PUT", "/api/v1/album/monitor", async () => {
            if (!readsStillWatched) lidarr!.answerFrom(stillWatched);
            readsStillWatched = true;
        });
        const searched = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });

        await manager.checkWaitingJobs(emptySnapshot());

        const refusedAt = lidarr!.asked.findIndex((a) => a.method === "PUT" && a.path === "/api/v1/album/monitor");
        expect(lidarr!.asked[refusedAt + 1]).toMatchObject({ method: "GET", path: albumRead });

        expect(await prisma.lidarrReleaseOwed.findMany({ where: OURS })).toEqual([
            expect.objectContaining({ lidarrAlbumId: NATURALLY.lidarrId, lidarrRef: null, mbids: [NATURALLY.mbid] }),
        ]);
        while (!soulseek.finish) await new Promise((resolve) => setTimeout(resolve, 25));
        lidarr!.allow();
        const unmonitorsBefore = unmonitors(NATURALLY.lidarrId);
        const { queueCleaner } = await import("../../jobs/queueCleaner");
        // Past the minute a record waits before the stuck-work check pays it.
        await prisma.lidarrReleaseOwed.updateMany({ where: OURS, data: { createdAt: new Date(Date.now() - 120_000) } });

        await queueCleaner.recoverStuckWork();

        expect(unmonitors(NATURALLY.lidarrId)).toBe(unmonitorsBefore + 1);
        expect(await prisma.lidarrReleaseOwed.count({ where: OURS })).toBe(0);
        expect(await row(searched.id)).toMatchObject({ status: "processing", metadata: expect.objectContaining({ currentSource: "soulseek" }) });
        soulseek.finish();
        expect(await settled(searched.id)).toMatchObject({ status: "completed" });
    });

    it("leaves a job with Lidarr when what Lidarr holds of it cannot be owed", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });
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
            lidarrAlbumId: NATURALLY.lidarrId,
            metadata: expect.not.objectContaining({ currentSource: "soulseek" }),
        });
    });

    it("owes the download of a grab that landed after the cycle read the job, and leaves Lidarr's queue a minute to list it", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });
        lidarr!.whileAsked("GET", "/api/v1/command/951", async () => {
            const grabbed = { downloadId: "GRAB-LATE", lidarrAlbumId: NATURALLY.lidarrId, albumMbid: NATURALLY.mbid, bundle: false };
            expect(await downloadJobs.grab([searched], grabbed)).toHaveLength(1);
        });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await prisma.lidarrReleaseOwed.findMany({ where: OURS })).toEqual([
            expect.objectContaining({ lidarrRef: "GRAB-LATE", lidarrAlbumId: NATURALLY.lidarrId, mbids: [NATURALLY.mbid] }),
        ]);
        // Not yet in the queue would count as let go: the stuck-work check asks once the minute is up.
        expect(lidarr!.asked.some((a) => a.path.startsWith("/api/v1/queue"))).toBe(false);
        expect(await settled(searched.id)).toMatchObject({ status: "completed", lidarrRef: null });
    });

    it("no grab in the wait after Lidarr's last search goes on to Soulseek", async () => {
        await scenario("junk-removed");
        const longAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const waiting = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { searchFinishedAt: longAgo });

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
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId, lidarrRef: "DL-GONE" }, { requestedTracks: wanted });

        await removedInLidarr(gone.id);

        expect(soulseekDownload).toHaveBeenCalledWith(ARTIST, OUT_OF_IT.title, wanted, expect.any(String), expect.anything(), expect.any(Function));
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
        const failing = jest.spyOn(downloadJobs, "failAndStop").mockRejectedValueOnce(new Error("could not extend file"));
        try {
            await expect(manager.failHeldDownloads()).rejects.toThrow("could not extend file");
            const stop = { reason: "Lidarr is turned off", remove: false };
            expect(failing).toHaveBeenCalledTimes(1); // the job Soulseek took is never failed here
            expect(failing).toHaveBeenCalledWith([expect.objectContaining({ id: tried.id })], stop.reason, stop, {});
        } finally {
            failing.mockRestore();
        }

        expect(await settled(taken.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
    });

    it("Soulseek still carries on a job it took when paying what Lidarr held of it throws", async () => {
        await scenario("nothing-found");
        const searched = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 951 });
        const broken = jest.spyOn(lidarrService, "isEnabled").mockRejectedValue(new Error("connection reset"));
        try {
            await manager.checkWaitingJobs(emptySnapshot());
            // Paying is the cycle's one ask whether Lidarr is on.
            expect(broken).toHaveBeenCalledTimes(1);
        } finally {
            broken.mockRestore();
        }

        expect(await settled(searched.id)).toMatchObject({ status: "completed" });
        expect(await prisma.lidarrReleaseOwed.findMany({ where: OURS })).toEqual([expect.objectContaining({ lidarrAlbumId: NATURALLY.lidarrId })]);
    });

    it("fails once with each source's reason when Soulseek fails too", async () => {
        await scenario("junk-removed");
        soulseekDownload.mockResolvedValue({ successful: 0, failed: TRACKS.length, files: [] } as any);
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId, lidarrRef: "DL-GONE" });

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
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId, lidarrRef: "DL-GONE" }, { soulseekAttempts: 1 });

        const r = await removedInLidarr(gone.id);

        expect(r).toMatchObject({ status: "failed", error: "Lidarr removed the download without importing it" });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a job that already tried Soulseek is not sent back, whatever the order now says", async () => {
        await scenario("junk-removed");
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId, lidarrRef: "DL-GONE" }, { soulseekAttempts: 1 });

        expect(await removedInLidarr(gone.id)).toMatchObject({ status: "failed" });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("with no fallback the job fails as before", async () => {
        await scenario("junk-removed", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        const gone = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId, lidarrRef: "DL-GONE" });

        expect(await removedInLidarr(gone.id)).toMatchObject({ status: "failed", error: "Lidarr removed the download without importing it" });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a search check failing for the whole grab wait fails the job as Lidarr not answering", async () => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        lidarr!.refuse("GET", "/api/v1/command/952");
        const failing = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, {
            searchCommandId: 952,
            searchCheckFailing: { commandId: 952, since: Date.now() - 16 * 60 * 1000, lastAt: Date.now() - 2 * 60 * 1000 },
        });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(lidarr!.asked.filter((a) => a.path === "/api/v1/command/952")).toHaveLength(1);
        const ended = await settled(failing.id);
        expect(ended).toMatchObject({ status: "failed", metadata: expect.objectContaining({ statusText: "Lidarr not answering" }) });
        expect(ended.error).toMatch(/Lidarr/);
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a search check Lidarr refuses its API key to fails the job at once, as a refused key", async () => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        lidarr!.refuse("GET", "/api/v1/command/952", "refusedKey");
        const refused = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 952 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(lidarr!.asked.filter((a) => a.path === "/api/v1/command/952")).toHaveLength(1);
        expect(await settled(refused.id)).toMatchObject({
            status: "failed", error: "Lidarr refused the API key",
            metadata: expect.objectContaining({ statusText: "Lidarr refused the API key" }),
        });
        expect(soulseekDownload).not.toHaveBeenCalled();
    });

    it("a search check Lidarr refuses its API key to goes on to Soulseek when Soulseek follows", async () => {
        await scenario("nothing-found");
        lidarr!.refuse("GET", "/api/v1/command/952", "refusedKey");
        const refused = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 952 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(await settled(refused.id)).toMatchObject({ status: "completed" });
        expect(soulseekDownload).toHaveBeenCalledTimes(1);
    });

    it("a run that met a refused API key fails the search checks after it without asking Lidarr again", async () => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        lidarr!.refuse("GET", "/api/v1/command/", "refusedKey");
        const first = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { searchCommandId: 951 });
        const second = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId }, { searchCommandId: 952 });

        await manager.checkWaitingJobs(emptySnapshot());

        expect(lidarr!.asked.filter((a) => a.path.startsWith("/api/v1/command/"))).toHaveLength(1);
        for (const { id } of [first, second]) {
            expect(await settled(id)).toMatchObject({
                status: "failed", error: "Lidarr refused the API key",
                metadata: expect.objectContaining({ statusText: "Lidarr refused the API key" }),
            });
        }
    });

    it("a snapshot Lidarr refused its API key for fails the waiting search checks, without asking Lidarr for them", async () => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        lidarr!.refuse("GET", "/api/v1/", "refusedKey");
        const checking = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { searchCommandId: 951 });
        const run = { silent: false };

        const snapshot = await lidarrService.getReconciliationSnapshot(run);
        await manager.checkWaitingJobs(snapshot, run);

        expect(snapshot).toBeNull();
        expect(lidarr!.asked.filter((a) => a.path.startsWith("/api/v1/command/"))).toHaveLength(0);
        expect(await settled(checking.id)).toMatchObject({ status: "failed", error: "Lidarr refused the API key" });
    });

    it("a snapshot refused with Lidarr's own 401 reply is no answer, and fails the search checks the same", async () => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        lidarr!.refuse("GET", "/api/v1/", "refusedKeyBodied");
        const checking = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { searchCommandId: 951 });
        const run = { silent: false };

        const snapshot = await lidarrService.getReconciliationSnapshot(run);
        await manager.checkWaitingJobs(snapshot, run);

        expect(run).toEqual({ silent: true, keyRefused: true });
        expect(await settled(checking.id)).toMatchObject({ status: "failed", error: "Lidarr refused the API key" });
    });

    it("a search check with no search command stays waiting while the run knows the key is refused", async () => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        const waiting = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId });

        await manager.checkWaitingJobs(null, { silent: true, keyRefused: true });

        expect((await row(waiting.id)).status).toBe("processing");
    });

    it("a snapshot Lidarr gave no answer to leaves the waiting search checks waiting", async () => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        const checking = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { searchCommandId: 951 });

        await manager.checkWaitingJobs(null, { silent: true });

        expect((await row(checking.id)).status).toBe("processing");
    });

    it.each([
        ["a Discover job", async () => {
            const week = await prisma.discoveryBatch.create({
                data: { userId: USER, weekStart: new Date("2026-10-19T00:00:00.000Z"), targetSongCount: 1, totalAlbums: 1, status: "downloading" },
            });
            return { data: { discoveryBatchId: week.id }, metadata: {}, week };
        }],
        ["a job a bundle already failed", async () => ({ data: {}, metadata: { hadBundle: true }, week: null })],
    ])("%s whose finished search finds the album gone ends as Not in Lidarr", async (_, make) => {
        await scenario("nothing-found", { downloadSource: "lidarr", primaryFailureFallback: "none" });
        lidarr!.answerFrom(deletedAlbumReplies());
        const { data, metadata, week } = await make();
        try {
            const gone = await job(OUT_OF_IT, { lidarrAlbumId: DELETED_ALBUM, ...data }, { searchCommandId: 951, ...metadata });

            await manager.checkWaitingJobs(emptySnapshot());

            const ended = await settled(gone.id);
            expect(ended).toMatchObject({ status: "failed", error: expect.stringContaining("no longer has") });
            expect((ended.metadata as any).statusText).toBe("Not in Lidarr");
        } finally {
            await clearDownloads(USER);
            if (week) await prisma.discoveryBatch.delete({ where: { id: week.id } });
        }
    });

    it("an album removed from Lidarr, or a cancel, never goes to Soulseek", async () => {
        const recorded = await scenario("album-deleted");
        const deleted = recorded.webhooks.find((w) => w.eventType === "AlbumDelete")!.payload;
        const removed = await job(OUT_OF_IT, { lidarrAlbumId: deleted.album.id, lidarrRef: "DL-A" });
        const cancelled = await job(NATURALLY, { lidarrAlbumId: NATURALLY.lidarrId, lidarrRef: "DL-B" });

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
        const waiting = await job(OUT_OF_IT, { lidarrAlbumId: OUT_OF_IT.lidarrId }, { searchFinishedAt: longAgo });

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
