/**
 * A generation the person cancelled while it ran makes no week: right before it would make one, it reads the cancel
 * mark under the person's generate lock, and with the mark set creates no batch and no download jobs, answers
 * `cancelled` without throwing, and frees the artists turn. With no mark, or after a generate cleared it, the week is
 * made as before. Real database and Redis; the seed lookup, recommendations and acquisition are stubbed.
 */
import { randomUUID } from "crypto";
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { closeQueue } from "../../__tests__/helpers/closeQueue";
import { distributedLock } from "../../utils/distributedLock";
import { discoverQueue } from "../../workers/queues";
import { discoveryAlbumLifecycle, discoverySeeding } from "../discovery";
import { acquisitionService } from "../acquisitionService";
import { cancelWeeklyJob, generateLockKey, queueWeeklyJob, weeklyJobId } from "../discovery/weeklyJob";
import { processDiscoverWeekly } from "../../workers/processors/discoverProcessor";

jest.setTimeout(60_000);

const USER = "zz_discover_cancelled_user";

let discoverWeeklyService: typeof import("../discoverWeekly").discoverWeeklyService;

beforeAll(async () => {
    ({ discoverWeeklyService } = await import("../discoverWeekly"));
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "admin", tokenVersion: 0 } });
    await prisma.userDiscoverConfig.create({ data: { userId: USER, enabled: true, playlistSize: 2 } });
});

async function clearQueue() {
    const job = await discoverQueue.getJob(weeklyJobId(USER));
    if (job) await job.remove().catch(() => undefined);
}

afterEach(async () => {
    jest.restoreAllMocks();
    // Clears the mark a test left, then the job that put in.
    await queueWeeklyJob(USER);
    await clearQueue();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeQueue(discoverQueue);
    await closeClient(redisClient);
    await closeEngineConnections();
});

beforeEach(() => {
    jest.spyOn(discoveryAlbumLifecycle, "processBeforeGeneration").mockResolvedValue(undefined as never);
    jest.spyOn(discoverySeeding, "getSeedArtists").mockResolvedValue([{ name: "Brad Sucks", mbid: null }] as never);
    jest.spyOn(discoverWeeklyService as never, "prefetchSimilarArtists").mockResolvedValue(new Map() as never);
    jest.spyOn(discoverWeeklyService as never, "findRecommendedAlbumsMultiStrategy").mockResolvedValue([
        { artistName: "Brad Sucks", albumTitle: "One", albumMbid: randomUUID(), similarity: 0.8, tier: "medium" },
        { artistName: "Brad Sucks", albumTitle: "Two", albumMbid: randomUUID(), similarity: 0.8, tier: "medium" },
    ] as never);
    jest.spyOn(acquisitionService, "acquireAlbum").mockResolvedValue({ success: false, error: "not found" });
    jest.spyOn(acquisitionService, "hasDownloadSource").mockResolvedValue(true);
    // The week's ending is not under test; a no-jobs week would otherwise run it.
    jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
});

const weeks = () => prisma.discoveryBatch.count({ where: { userId: USER } });
const downloads = () => prisma.downloadJob.count({ where: { userId: USER } });

it("makes no week when the generation was cancelled, and answers cancelled without throwing", async () => {
    await cancelWeeklyJob(USER);

    const result = await discoverWeeklyService.generatePlaylist({ userId: USER });

    expect(result).toEqual({ success: false, cancelled: true, batchId: null, downloadsQueued: 0 });
    expect(await weeks()).toBe(0);
    expect(await downloads()).toBe(0);
    expect(acquisitionService.acquireAlbum).not.toHaveBeenCalled();
    expect(await distributedLock.isHeld("discover-lidarr-artists")).toBe(false);
    expect(await distributedLock.isHeld(generateLockKey(USER))).toBe(false);
});

it("makes its week when nothing was cancelled", async () => {
    const result = await discoverWeeklyService.generatePlaylist({ userId: USER });

    expect(result).toMatchObject({ success: true, batchId: expect.any(String) });
    expect(await weeks()).toBe(1);
    expect(await downloads()).toBe(2);
});

it("makes its week when a generate after the cancel cleared the mark", async () => {
    await cancelWeeklyJob(USER);
    await queueWeeklyJob(USER);

    const result = await discoverWeeklyService.generatePlaylist({ userId: USER });

    expect(result).toMatchObject({ success: true, batchId: expect.any(String) });
    expect(await weeks()).toBe(1);
});

it("waits for a held generate lock, then makes its week", async () => {
    const taken = await distributedLock.acquire(generateLockKey(USER), 30_000);
    if (taken.outcome !== "acquired") throw new Error("lock not taken");

    const generation = discoverWeeklyService.generatePlaylist({ userId: USER });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await weeks()).toBe(0);
    await taken.lease.release();

    expect(await generation).toMatchObject({ success: true });
    expect(await weeks()).toBe(1);
});

it("makes nothing when the cancel holding the lock marks it", async () => {
    const taken = await distributedLock.acquire(generateLockKey(USER), 30_000);
    if (taken.outcome !== "acquired") throw new Error("lock not taken");

    const generation = discoverWeeklyService.generatePlaylist({ userId: USER });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await cancelWeeklyJob(USER);
    await taken.lease.release();

    expect(await generation).toMatchObject({ cancelled: true });
    expect(await weeks()).toBe(0);
});

it("answers a cancelled job as not successful, without throwing, so the queue does not retry it", async () => {
    await cancelWeeklyJob(USER);
    const job = { id: "zz-cancelled", data: { userId: USER }, updateProgress: jest.fn() };

    const result = await processDiscoverWeekly(job as never);

    expect(result).toEqual({ success: false, downloadsQueued: 0, error: "Cancelled by user" });
});
