/**
 * A tray retry's week is worked by `workRetryWeek`: its albums one after another, each with the week's own stop. A week
 * that ends while an album is in its Soulseek search, or waiting for a queue slot, aborts it, and no later album is
 * started; a week that stays running gets every album, and the watch asks about it no more once the work is done.
 * The work never throws: a crash ends the week through `failBatch`. Real database and Redis and the real acquisition;
 * Soulseek, MusicBrainz and Lidarr's start are stubbed.
 */
import { randomUUID } from "crypto";
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import * as downloadJobs from "../downloads/jobs";
import { acquisitionService } from "../acquisitionService";
import { createDiscoveryDownloadJob } from "../discovery/discoveryDownloadJob";
import { soulseekService } from "../soulseek";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { musicBrainzService } from "../musicbrainz";
import { answered } from "../../utils/outcome";
import * as discoverArtistCleanup from "../discovery/discoverArtistCleanup";
import { logger } from "../../utils/logger";
import { expectLog } from "../../__tests__/helpers/expectedLogs";

jest.setTimeout(60_000);

const USER = "zz_discover_retry_week_user";

let discoverWeeklyService: typeof import("../discoverWeekly").discoverWeeklyService;
let WEEK_END_POLL_MS: number;

beforeAll(async () => {
    ({ discoverWeeklyService, WEEK_END_POLL_MS } = await import("../discoverWeekly"));
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "admin", tokenVersion: 0 } });
});

const queue = () => (acquisitionService as any).albumQueue;
let releaseHeld: () => void;
let held: Promise<void>;
let search: jest.SpyInstance;
let handedOff: jest.SpyInstance;
let concurrency: number;

beforeEach(() => {
    held = new Promise<void>((resolve) => { releaseHeld = resolve; });
    concurrency = queue().concurrency;
    jest.spyOn(acquisitionService as never, "updateQueueConcurrency").mockResolvedValue(undefined as never);
    jest.spyOn(acquisitionService as never, "sourcesSetUp").mockResolvedValue({ settings: {}, soulseek: true, lidarr: true } as never);
    jest.spyOn(acquisitionService as never, "getDownloadBehavior").mockResolvedValue(
        { primarySource: "soulseek", hasFallbackSource: true, fallbackSource: "lidarr" } as never);
    jest.spyOn(acquisitionService as never, "canonicalArtistName").mockImplementation((async (r: { artistName: string }) => r.artistName) as never);
    jest.spyOn(musicBrainzService, "getAlbumCatalogue").mockResolvedValue(
        answered({ recordings: [{ title: "One", position: 1 }, { title: "Two", position: 2 }] }) as never);
    // The search stalls until its signal aborts, as a stalled slskd search does, or until the test lets it go.
    search = jest.spyOn(soulseekService, "searchAndDownloadAlbum").mockImplementation((async (...args: unknown[]) => {
        const signal = args[4] as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
            void held.then(resolve);
            signal?.addEventListener("abort", () =>
                reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), { once: true });
        });
        return { successful: 2, failed: 0, files: [], errors: [] };
    }) as never);
    jest.spyOn(simpleDownloadManager, "startDownload").mockResolvedValue({ success: false } as never);
    // The failed-week ending asks Lidarr to remove what nothing keeps; only its answer is stood in for.
    jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists").mockResolvedValue({ removed: 0, kept: 0, failed: [] });
    // The week's completed ending is not under test: only that the work hands the week over.
    handedOff = jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
});

afterEach(async () => {
    releaseHeld();
    await queue().onAllSettled();
    await downloadJobs.whenIdle();
    queue().concurrency = concurrency;
    jest.restoreAllMocks();
    await prisma.notification.deleteMany({ where: { userId: USER } });
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeClient(redisClient);
    await closeEngineConnections();
});

const ALBUMS = ["Drukqs", "Windowlicker"];

/** A week as the retry route makes it: downloading, one pending job per album. */
async function retryWeek(albums = ALBUMS) {
    return prisma.$transaction(async (tx) => {
        const batch = await tx.discoveryBatch.create({
            data: {
                userId: USER, generationId: randomUUID(), weekStart: new Date("2026-10-05T00:00:00.000Z"),
                targetSongCount: albums.length, totalAlbums: albums.length, status: "downloading",
            },
        });
        for (const albumTitle of albums) {
            await createDiscoveryDownloadJob(tx, {
                userId: USER, batchId: batch.id, musicPath: "/music", similarity: 0.8,
                album: { artistName: "Aphex Twin", albumTitle, albumMbid: randomUUID() },
                extraMetadata: { retryOfUnavailable: true },
            });
        }
        return batch;
    });
}
const batchRow = (id: string) => prisma.discoveryBatch.findUniqueOrThrow({ where: { id } });
const jobsOf = (batchId: string) => prisma.downloadJob.findMany({ where: { discoveryBatchId: batchId }, orderBy: { createdAt: "asc" } });
const searched = () => search.mock.calls.map(([, album]) => album);

/** Waits until `done` answers true, checking every 20 ms, for up to 10 s. */
async function until(done: () => boolean | Promise<boolean>) {
    for (let waited = 0; !(await done()); waited += 20) {
        if (waited > 10_000) throw new Error("timed out waiting");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

/** How many times the week is read over one poll interval and a margin, from now. */
async function weekReadsOverAPoll(weekId: string) {
    const read = jest.spyOn(prisma.discoveryBatch, "findUnique");
    await new Promise((resolve) => setTimeout(resolve, WEEK_END_POLL_MS + 1_000));
    const reads = read.mock.calls.filter(([args]) => (args as { where: { id?: string } }).where.id === weekId).length;
    read.mockRestore();
    return reads;
}

/** The work's end, or "still running" once one poll interval and a margin have passed. */
const withinOnePoll = <T>(work: Promise<T>) => Promise.race([
    work,
    new Promise<"still running">((resolve) => setTimeout(() => resolve("still running"), WEEK_END_POLL_MS + 2_000)),
]);

it("a week that ends while its first album is in its Soulseek search aborts the search and starts no later album", async () => {
    const infoLogged = jest.spyOn(logger, "info");
    const week = await retryWeek();
    const work = discoverWeeklyService.workRetryWeek(week);
    await until(() => search.mock.calls.length === 1);

    expect(await discoverWeeklyService.failBatch(week.id, "Cancelled by user")).toBe(true);

    expect(await withinOnePoll(work)).toBeUndefined();
    await queue().onAllSettled();
    expect(searched()).toEqual(["Drukqs"]);
    const jobs = await jobsOf(week.id);
    expect(jobs.map((job) => job.status)).toEqual(["failed", "failed"]);
    expect(await batchRow(week.id)).toMatchObject({ status: "failed", errorMessage: "Cancelled by user", completedAlbums: 0, failedAlbums: 0 });
    expect(handedOff).toHaveBeenCalledWith(week.id);
    // The aborted album is counted neither as done nor as failed.
    // The log line carries the tally: the saved one refuses a week that has left downloading.
    expect(infoLogged).toHaveBeenCalledWith(expect.stringContaining("handed to completion flow: 0 ok, 0 failed"));
});

it("a week that ends while its first album waits for a queue slot never starts either album, and logs no failure", async () => {
    const logged = expectLog("error");
    const infoLogged = jest.spyOn(logger, "info");
    queue().concurrency = 1;
    // Another person's album holds the only slot.
    const other = acquisitionService.acquireAlbum(
        { artistName: "Someone Else", albumTitle: "Their Album", mbid: randomUUID() }, { userId: USER });
    await until(() => search.mock.calls.length === 1);
    const week = await retryWeek();
    const work = discoverWeeklyService.workRetryWeek(week);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(await discoverWeeklyService.failBatch(week.id, "Cancelled by user")).toBe(true);

    expect(await withinOnePoll(work)).toBeUndefined();
    releaseHeld();
    await other;
    await queue().onIdle();
    expect(searched()).toEqual(["Their Album"]);
    expect((await jobsOf(week.id)).map((job) => job.status)).toEqual(["failed", "failed"]);
    // The week's own stop is neither a failed album nor an error worth logging.
    expect(logged).not.toHaveBeenCalledWith(expect.stringContaining("Error acquiring"), expect.anything());
    expect(infoLogged).toHaveBeenCalledWith(expect.stringContaining("Stopped (Discover week ended): Aphex Twin - Drukqs"));
    // The log line carries the tally: the saved one refuses a week that has left downloading.
    expect(infoLogged).toHaveBeenCalledWith(expect.stringContaining("handed to completion flow: 0 ok, 0 failed"));
});

it("a week that stays running gets every album, with the tally saved, and the watch asks no more once done", async () => {
    const week = await retryWeek();
    releaseHeld();

    await discoverWeeklyService.workRetryWeek(week);

    expect(searched()).toEqual(ALBUMS);
    expect((await jobsOf(week.id)).map((job) => job.status)).toEqual(["completed", "completed"]);
    expect(await batchRow(week.id)).toMatchObject({ status: "downloading", completedAlbums: 2, failedAlbums: 0 });
    expect(handedOff).toHaveBeenCalledTimes(1);
    expect(await weekReadsOverAPoll(week.id)).toBe(0);
});

it("a crash after its albums ends the week through failBatch and the work still answers", async () => {
    const logged = expectLog("error");
    const week = await retryWeek([ALBUMS[0]]);
    releaseHeld();
    handedOff.mockRejectedValue(new Error("reconcile exploded"));

    await expect(discoverWeeklyService.workRetryWeek(week)).resolves.toBeUndefined();

    expect(await batchRow(week.id)).toMatchObject({ status: "failed", errorMessage: "Retry processing crashed" });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(week.id), expect.objectContaining({ message: "reconcile exploded" }));
    expect(await weekReadsOverAPoll(week.id)).toBe(0);
});
