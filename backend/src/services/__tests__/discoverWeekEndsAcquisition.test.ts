/**
 * A Discover week that ends while its generation is starting its downloads stops them within one poll of the week:
 * an album held in its Soulseek search is aborted and ends cancelled with no next source tried, and an album still
 * waiting for a queue slot never starts. A week that stays running is not stopped. Real database and Redis and the
 * real acquisition; the seed lookup, recommendations, Soulseek, MusicBrainz and Lidarr's start are stubbed.
 */
import { randomUUID } from "crypto";
import type { Job } from "bullmq";
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { closeQueue } from "../../__tests__/helpers/closeQueue";
import { discoverQueue } from "../../workers/queues";
import { discoveryAlbumLifecycle, discoverySeeding } from "../discovery";
import { acquisitionService } from "../acquisitionService";
import * as downloadJobs from "../downloads/jobs";
import { soulseekService } from "../soulseek";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { musicBrainzService } from "../musicbrainz";
import { answered } from "../../utils/outcome";
import type { WeeklyJobData } from "../discovery/weeklyJob";
import { processDiscoverWeekly } from "../../workers/processors/discoverProcessor";

jest.setTimeout(60_000);

const USER = "zz_discover_week_ends_user";

let discoverWeeklyService: typeof import("../discoverWeekly").discoverWeeklyService;
let WEEK_END_POLL_MS: number;

beforeAll(async () => {
    ({ discoverWeeklyService, WEEK_END_POLL_MS } = await import("../discoverWeekly"));
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "admin", tokenVersion: 0 } });
    await prisma.userDiscoverConfig.create({ data: { userId: USER, enabled: true, playlistSize: 2 } });
});

const queue = () => (acquisitionService as any).albumQueue;
let releaseHeld: () => void;
let held: Promise<void>;
let search: jest.SpyInstance;
let startDownload: jest.SpyInstance;
let concurrency: number;

beforeEach(() => {
    held = new Promise<void>((resolve) => { releaseHeld = resolve; });
    concurrency = queue().concurrency;
    jest.spyOn(acquisitionService as never, "updateQueueConcurrency").mockResolvedValue(undefined as never);
    jest.spyOn(discoveryAlbumLifecycle, "processBeforeGeneration").mockResolvedValue(undefined as never);
    jest.spyOn(discoverySeeding, "getSeedArtists").mockResolvedValue([{ name: "Brad Sucks", mbid: null }] as never);
    jest.spyOn(discoverWeeklyService as never, "prefetchSimilarArtists").mockResolvedValue(new Map() as never);
    jest.spyOn(discoverWeeklyService as never, "findRecommendedAlbumsMultiStrategy").mockImplementation((async () => [
        { artistName: "Brad Sucks", albumTitle: "Week Album", albumMbid: randomUUID(), similarity: 0.8, tier: "medium" },
    ]) as never);
    jest.spyOn(acquisitionService, "hasDownloadSource").mockResolvedValue(true);
    // Soulseek first, Lidarr after it, both set up.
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
    startDownload = jest.spyOn(simpleDownloadManager, "startDownload").mockResolvedValue({ success: false } as never);
    // The week's completed ending is not under test.
    jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
});

afterEach(async () => {
    releaseHeld();
    await queue().onIdle();
    queue().concurrency = concurrency;
    jest.restoreAllMocks();
    await prisma.notification.deleteMany({ where: { userId: USER } });
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeQueue(discoverQueue);
    await closeClient(redisClient);
    await closeEngineConnections();
});

const run = () => processDiscoverWeekly(
    { id: "zz-week-ends", data: { userId: USER, generationId: randomUUID() }, updateProgress: jest.fn() } as unknown as Job<WeeklyJobData>);
const week = async () => (await prisma.discoveryBatch.findFirstOrThrow({ where: { userId: USER } }));
const weekJob = async () => prisma.downloadJob.findFirstOrThrow({ where: { userId: USER, discoveryBatchId: { not: null } } });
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

/** Makes the album queue race a running album against its signal, as p-queue 9.1.0 does and Jest's double does not. */
function queueRacesTheStop() {
    const add = queue().add.bind(queue());
    jest.spyOn(queue(), "add").mockImplementation(((fn: () => Promise<unknown>, options: { signal?: AbortSignal } = {}) => {
        const { signal } = options;
        const ran = add(async () => { signal?.throwIfAborted(); return fn(); });
        if (!signal) return ran;
        return Promise.race([ran, new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
    }) as never);
}

/** The generation's answer, or "still running" once one poll interval and a margin have passed. */
const withinOnePoll = <T>(generation: Promise<T>) => Promise.race([
    generation,
    new Promise<"still running">((resolve) => setTimeout(() => resolve("still running"), WEEK_END_POLL_MS + 2_000)),
]);

it.each([
    ["the attempt's own stopped answer", () => undefined],
    ["the queue's rejection, as p-queue answers", queueRacesTheStop],
])("a week that ends while an album is in its Soulseek search aborts the search; the album ends cancelled, with no next source (%s)", async (_how, queueAs) => {
    queueAs();
    const generation = run();
    await until(() => search.mock.calls.length === 1);
    const ended = await week();
    // The week's own stop of its downloads hits a database fault, so only the week's status says it ended.
    const findRunning = jest.spyOn(downloadJobs, "findActiveInWeeks").mockRejectedValueOnce(new Error("database blip"));

    expect(await discoverWeeklyService.failBatch(ended.id, "Cancelled by user")).toBe(true);
    expect(findRunning).toHaveBeenCalledWith([ended.id]);

    expect(await withinOnePoll(generation)).toEqual({ success: true, batchId: ended.id, downloadsQueued: 0 });
    await queue().onIdle();
    expect(await weekJob()).toMatchObject({ status: "failed", error: "Import cancelled" });
    expect(startDownload).not.toHaveBeenCalled();
    const logs = (await week()).logs as Array<{ message: string }>;
    expect(logs.map((entry) => entry.message)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/acquir/i)]));
});

it("a week that ends while its album waits for a queue slot never starts it", async () => {
    queue().concurrency = 1;
    // Another person's album holds the only slot.
    const other = acquisitionService.acquireAlbum(
        { artistName: "Someone Else", albumTitle: "Their Album", mbid: randomUUID() }, { userId: USER });
    await until(() => search.mock.calls.length === 1);
    const generation = run();
    await until(async () => (await prisma.downloadJob.count({ where: { userId: USER, discoveryBatchId: { not: null } } })) === 1);
    const ended = await week();

    expect(await discoverWeeklyService.failBatch(ended.id, "Cancelled by user")).toBe(true);

    expect(await withinOnePoll(generation)).toEqual({ success: true, batchId: ended.id, downloadsQueued: 0 });
    releaseHeld();
    await other;
    await queue().onIdle();
    expect(searched()).toEqual(["Their Album"]);
    expect(await weekJob()).toMatchObject({ status: "failed" });
});

it("a week that stays running keeps its album's search going past a poll, to its end", async () => {
    const generation = run();
    await until(() => search.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, WEEK_END_POLL_MS + 1_000));
    releaseHeld();

    const made = await generation;

    expect(made).toMatchObject({ success: true, downloadsQueued: 1 });
    expect(await weekJob()).toMatchObject({ status: "completed" });
    expect(await weekReadsOverAPoll(made.batchId!)).toBe(0);
});

it("a try whose album's failure cannot be written throws, and stops asking about its week", async () => {
    jest.spyOn(acquisitionService, "acquireAlbum").mockRejectedValue(new Error("slskd went away"));
    const fail = jest.spyOn(downloadJobs, "fail").mockRejectedValueOnce(new Error("database blip"));

    await expect(run()).rejects.toThrow("database blip");

    const { id } = await week();
    expect(fail).toHaveBeenCalledWith([expect.objectContaining({ id: (await weekJob()).id })], expect.any(String));
    expect(await weekReadsOverAPoll(id)).toBe(0);
});

it("an album that fails for its own reason after its week ended still counts, and a fault writing that failure throws", async () => {
    jest.spyOn(acquisitionService, "acquireAlbum").mockImplementation(async () => {
        expect(await discoverWeeklyService.failBatch((await week()).id, "Cancelled by user")).toBe(true);
        // Past the poll that reads the ended week, so the try's stop has aborted.
        await new Promise((resolve) => setTimeout(resolve, WEEK_END_POLL_MS + 1_000));
        throw new Error("slskd went away");
    });
    const fail = jest.spyOn(downloadJobs, "fail").mockRejectedValueOnce(new Error("database blip"));

    await expect(run()).rejects.toThrow("database blip");

    expect(fail).toHaveBeenCalledWith([expect.objectContaining({ id: (await weekJob()).id })], expect.any(String));
});
