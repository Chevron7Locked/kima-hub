/**
 * BullMQ runs a generation again after a failed try or a restart. A rerun of a generation that made its week finds that
 * week by the generation's id (one queued before ids, by the week made since it was queued): it clears nothing, makes
 * no second week, and starts only the downloads still pending while the week is downloading and not cancelled, leaving
 * them to a live try still starting them; beside a try that lost its lock, each album goes to the try that claimed it,
 * and a tray retry's replacement to the retry. A first try that could not record an album's failure throws, so the
 * rerun starts it. A generation queued anew makes a week of its own; a cancelled one clears nothing. A generation that
 * cannot succeed by trying again is final; one that found nothing while a music source did not answer is tried again.
 * A download the week's cancel reached while it waited its turn is not started. Real database and Redis; the seed
 * lookup, recommendations and acquisition are stubbed.
 */
import { randomUUID } from "crypto";
import { UnrecoverableError, type Job } from "bullmq";
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { closeQueue } from "../../__tests__/helpers/closeQueue";
import { discoverQueue } from "../../workers/queues";
import { discoveryAlbumLifecycle, discoverySeeding } from "../discovery";
import { acquisitionService } from "../acquisitionService";
import * as downloadJobs from "../downloads/jobs";
import { notificationService } from "../notificationService";
import { deezerService } from "../deezer";
import { listenBrainzService } from "../listenBrainz";
import { sourcePauseController } from "../sourcePauseController";
import { distributedLock } from "../../utils/distributedLock";
import { LockHeldError } from "../../utils/lockErrors";
import { failureReason } from "../downloads/failureReason";
import { musicBrainzService } from "../musicbrainz";
import { absent, answered, permanent, transient } from "../../utils/outcome";
import {
    cancelWeeklyJob, GenerationRefused, queueWeeklyJob, type WeeklyJobData, weeklyJobId,
} from "../discovery/weeklyJob";
import { processDiscoverWeekly } from "../../workers/processors/discoverProcessor";

jest.setTimeout(60_000);

const USER = "zz_discover_rerun_user";

let discoverWeeklyService: typeof import("../discoverWeekly").discoverWeeklyService;
let weekDownloadsLockKey: typeof import("../discoverWeekly").weekDownloadsLockKey;

beforeAll(async () => {
    ({ discoverWeeklyService, weekDownloadsLockKey } = await import("../discoverWeekly"));
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "admin", tokenVersion: 0 } });
    await prisma.userDiscoverConfig.create({ data: { userId: USER, enabled: true, playlistSize: 2 } });
});

afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.userDiscoverConfig.update({ where: { userId: USER }, data: { enabled: true } });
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

let clear: jest.SpyInstance;
let seeds: jest.SpyInstance;
let prefetch: jest.SpyInstance;
let recommend: jest.SpyInstance;
let acquire: jest.SpyInstance;
let hasSource: jest.SpyInstance;

beforeEach(() => {
    clear = jest.spyOn(discoveryAlbumLifecycle, "processBeforeGeneration").mockResolvedValue(undefined as never);
    seeds = jest.spyOn(discoverySeeding, "getSeedArtists").mockResolvedValue([{ name: "Brad Sucks", mbid: null }] as never);
    prefetch = jest.spyOn(discoverWeeklyService as never, "prefetchSimilarArtists").mockResolvedValue(new Map() as never);
    recommend = jest.spyOn(discoverWeeklyService as never, "findRecommendedAlbumsMultiStrategy").mockImplementation(
        (async () => [
            { artistName: "Brad Sucks", albumTitle: "One", albumMbid: randomUUID(), similarity: 0.8, tier: "medium" },
            { artistName: "Brad Sucks", albumTitle: "Two", albumMbid: randomUUID(), similarity: 0.8, tier: "medium" },
        ]) as never,
    );
    // Started in Lidarr and left running, as acquisition does.
    acquire = jest.spyOn(acquisitionService, "acquireAlbum").mockImplementation((async (_request: unknown, context: { existingJobId: string }) => {
        await downloadJobs.start(context.existingJobId, { correlationId: randomUUID(), lidarrAlbumId: 7 });
        return { success: true, source: "lidarr" };
    }) as never);
    hasSource = jest.spyOn(acquisitionService, "hasDownloadSource").mockResolvedValue(true);
    // The week's ending is not under test; a no-jobs week would otherwise run it.
    jest.spyOn(discoverWeeklyService, "checkBatchCompletion").mockResolvedValue(undefined);
});

/** The real similar-artist lookups and recommender, for a seed no cache knows, against the given Deezer answer. */
function recommendFromSources(deezer: () => Promise<unknown>) {
    prefetch.mockRestore();
    recommend.mockRestore();
    seeds.mockResolvedValue([{ name: `zz unheard ${randomUUID()}`, mbid: null }] as never);
    jest.spyOn(deezerService, "getRelatedArtists").mockImplementation(deezer as never);
    jest.spyOn(listenBrainzService, "getSimilarArtists").mockResolvedValue([]);
}

const run = (generationId: string) =>
    processDiscoverWeekly({ id: "zz-rerun", data: { userId: USER, generationId }, updateProgress: jest.fn() } as unknown as Job<WeeklyJobData>);
const weeks = () => prisma.discoveryBatch.findMany({ where: { userId: USER } });
const startedJobs = () => acquire.mock.calls.map(([, context]) => context.existingJobId).sort();

/** A first try that made its week, then threw before it started any download. */
async function firstTryThrowsAfterMaking(generationId: string) {
    const claim = jest.spyOn(downloadJobs, "claimWeekPending").mockRejectedValueOnce(new Error("database blip"));
    await expect(run(generationId)).rejects.toThrow("database blip");
    const [week] = await weeks();
    expect(claim).toHaveBeenCalledWith(week.id, expect.any(String));
    claim.mockRestore();
    return { week, jobs: await prisma.downloadJob.findMany({ where: { discoveryBatchId: week.id }, orderBy: { id: "asc" } }) };
}

/** Waits until `done` answers true, checking every 20 ms, for up to 10 s. */
async function until(done: () => boolean) {
    for (let waited = 0; !done(); waited += 20) {
        if (waited > 10_000) throw new Error("timed out waiting");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe("a rerun of a generation", () => {
    it("answers the week it made, with no clear and no second week", async () => {
        const generationId = randomUUID();
        const first = await run(generationId);

        const again = await run(generationId);

        expect(again).toEqual({ success: true, batchId: first.batchId, downloadsQueued: 0 });
        expect(await weeks()).toHaveLength(1);
        expect(clear).toHaveBeenCalledTimes(1);
        expect(acquire).toHaveBeenCalledTimes(2);
    });

    it("starts the downloads the first try did not, and only those", async () => {
        const generationId = randomUUID();
        const { week, jobs } = await firstTryThrowsAfterMaking(generationId);
        await prisma.downloadJob.update({ where: { id: jobs[0].id }, data: { status: "processing" } });

        const again = await run(generationId);

        expect(again).toEqual({ success: true, batchId: week.id, downloadsQueued: 1 });
        expect(startedJobs()).toEqual([jobs[1].id]);
        expect(await weeks()).toHaveLength(1);
    });

    it("starts nothing in a week that has ended since", async () => {
        const generationId = randomUUID();
        const { week } = await firstTryThrowsAfterMaking(generationId);
        await prisma.discoveryBatch.update({ where: { id: week.id }, data: { status: "failed" } });

        const again = await run(generationId);

        expect(again).toEqual({ success: true, batchId: week.id, downloadsQueued: 0 });
        expect(acquire).not.toHaveBeenCalled();
    });

    it("answers its week though Discover was turned off since", async () => {
        const generationId = randomUUID();
        const first = await run(generationId);
        await prisma.userDiscoverConfig.update({ where: { userId: USER }, data: { enabled: false } });

        expect(await run(generationId)).toMatchObject({ success: true, batchId: first.batchId });
    });

    it("waits for a try still starting the week's downloads, then starts only what that try left pending", async () => {
        const generationId = randomUUID();
        const { week, jobs } = await firstTryThrowsAfterMaking(generationId);
        const held = await distributedLock.acquire(weekDownloadsLockKey(week.id), 30_000);
        if (held.outcome !== "acquired") throw new Error("the test could not take the week's lock");

        const again = run(generationId);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(acquire).not.toHaveBeenCalled();
        // The try holding the lock started one before it let go.
        await prisma.downloadJob.update({ where: { id: jobs[0].id }, data: { status: "processing" } });
        await held.lease.release();

        expect(await again).toEqual({ success: true, batchId: week.id, downloadsQueued: 1 });
        expect(startedJobs()).toEqual([jobs[1].id]);
    });

    it("finding the week's downloads still being started past its wait, leaves them to the try starting them", async () => {
        const generationId = randomUUID();
        const { week } = await firstTryThrowsAfterMaking(generationId);
        // Held past the lock's TTL, so its holder is alive and renewing it.
        jest.spyOn(distributedLock, "withLock").mockRejectedValueOnce(new LockHeldError(weekDownloadsLockKey(week.id)));

        expect(await run(generationId)).toEqual({ success: true, batchId: week.id, downloadsQueued: 0 });
        expect(acquire).not.toHaveBeenCalled();
    });

    it("of a cancelled generation starts none of its week's downloads", async () => {
        const generationId = randomUUID();
        await firstTryThrowsAfterMaking(generationId);
        await cancelWeeklyJob(USER);
        try {
            expect(await run(generationId)).toEqual({ success: false, downloadsQueued: 0, error: "Cancelled by user" });
            expect(acquire).not.toHaveBeenCalled();
        } finally {
            await queueWeeklyJob(USER); // clears the mark
            await (await discoverQueue.getJob(weeklyJobId(USER)))?.remove();
        }
    });

    it("starts an album whose failure the first try could not record", async () => {
        const generationId = randomUUID();
        acquire.mockRejectedValueOnce(new Error("lidarr down"));
        jest.spyOn(downloadJobs, "fail").mockRejectedValueOnce(new Error("database blip"));

        await expect(run(generationId)).rejects.toThrow("database blip");
        const [week] = await weeks();
        const pending = await prisma.downloadJob.findMany({ where: { discoveryBatchId: week.id, status: "pending" } });
        expect(pending).toHaveLength(1);
        acquire.mockClear();

        expect(await run(generationId)).toMatchObject({ batchId: week.id, downloadsQueued: 1 });
        expect(startedJobs()).toEqual([pending[0].id]);
    });

    it("fails on a lock found held inside the downloads' own work, rather than leave them to a try that is not there", async () => {
        const claim = jest.spyOn(downloadJobs, "claimWeekPending").mockRejectedValueOnce(new LockHeldError("another lock"));

        await expect(run(randomUUID())).rejects.toThrow(LockHeldError);
        expect(claim).toHaveBeenCalledTimes(1);
    });

    it("alongside a try that lost the week's downloads lock, starts none of the albums that try took", async () => {
        const generationId = randomUUID();
        const { week, jobs } = await firstTryThrowsAfterMaking(generationId);
        // Redis was away past the lock's TTL: each try runs the week's start as if it held the lock.
        const withLock = distributedLock.withLock.bind(distributedLock);
        jest.spyOn(distributedLock, "withLock").mockImplementation(((key: string, ttl: number, work: (signal: AbortSignal) => unknown, wait?: never) =>
            key === weekDownloadsLockKey(week.id) ? work(new AbortController().signal) : withLock(key, ttl, work as never, wait)) as never);
        const claim = jest.spyOn(downloadJobs, "claimWeekPending");
        // Each album waits its turn in the album queue, still pending, until both tries have read the week.
        let turn!: () => void;
        const turnCame = new Promise<void>((resolve) => { turn = resolve; });
        acquire.mockImplementation((async (_request: unknown, context: { existingJobId: string }) => {
            await turnCame;
            await downloadJobs.start(context.existingJobId, { correlationId: randomUUID(), lidarrAlbumId: 7 });
            return { success: true, source: "lidarr" };
        }) as never);

        const tries = Promise.all([run(generationId), run(generationId)]);
        await until(() => claim.mock.results.length === 2);
        await Promise.all(claim.mock.results.map((result) => result.value));
        await until(() => acquire.mock.calls.length >= jobs.length);
        expect(await prisma.downloadJob.count({ where: { discoveryBatchId: week.id, status: "pending" } })).toBe(jobs.length);
        turn();
        const answers = await tries;

        expect(startedJobs()).toEqual(jobs.map((job) => job.id).sort());
        expect(answers.reduce((sum, answer) => sum + answer.downloadsQueued, 0)).toBe(jobs.length);
    });

    it("leaves a week album's tray retry to the retry, not to a rerun of the week's start", async () => {
        const generationId = randomUUID();
        const { week, jobs } = await firstTryThrowsAfterMaking(generationId);
        await downloadJobs.fail([jobs[0]], "No sources");
        const failed = await prisma.downloadJob.findUniqueOrThrow({ where: { id: jobs[0].id } });
        const plan = downloadJobs.planRetry({ ...failed, discoveryBatch: { status: "downloading" } });
        if (!("kind" in plan) || plan.kind !== "album") throw new Error("expected an album plan");
        const retried = await downloadJobs.retryAlbum(failed, plan);
        if (!("replacement" in retried)) throw new Error("expected a replacement");

        expect(await run(generationId)).toEqual({ success: true, batchId: week.id, downloadsQueued: 1 });

        expect(startedJobs()).toEqual([jobs[1].id]);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: retried.replacement.id } })).toMatchObject({ status: "pending" });
    });

    it("running alongside the first try, makes one week between them", async () => {
        const generationId = randomUUID();

        const [one, two] = await Promise.all([run(generationId), run(generationId)]);

        expect(await weeks()).toHaveLength(1);
        expect(one.batchId).toBe(two.batchId);
    });
});

describe("a generation queued before generations had ids", () => {
    const queuedAt = Date.now() - 60_000;
    const legacyTry = (attemptsStarted: number) => ({
        id: "zz-rerun", data: { userId: USER }, timestamp: queuedAt, attemptsStarted, updateProgress: jest.fn(),
    }) as unknown as Job<WeeklyJobData>;

    it.each(["downloading", "failed"])("rerun, answers the week made since it was queued, still %s", async (status) => {
        // Last week's, made before the generation was queued: not its own.
        await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: new Date(), targetSongCount: 2, status: "completed", createdAt: new Date(queuedAt - 1) },
        });
        const made = await prisma.discoveryBatch.create({ data: { userId: USER, weekStart: new Date(), targetSongCount: 2, status } });

        expect(await processDiscoverWeekly(legacyTry(2))).toMatchObject({ batchId: made.id });
        expect(await weeks()).toHaveLength(2);
        expect(clear).not.toHaveBeenCalled();
    });

    it("on its first try after being queued again in its week, makes its own week, not the earlier run's", async () => {
        // The week's earlier run; BullMQ's retry kept the job's first timestamp.
        const earlier = await prisma.discoveryBatch.create({
            data: { userId: USER, weekStart: new Date(), targetSongCount: 2, status: "completed", completedAt: new Date() },
        });

        const answer = await processDiscoverWeekly(legacyTry(1));

        expect(answer.batchId).not.toBe(earlier.id);
        expect(await weeks()).toHaveLength(2);
    });
});

it("a generation queued anew in the same week makes a week of its own", async () => {
    await run(randomUUID());

    await run(randomUUID());

    expect(await weeks()).toHaveLength(2);
});

it("a generation cancelled before it starts clears nothing and makes no week", async () => {
    await cancelWeeklyJob(USER);
    try {
        expect(await run(randomUUID())).toEqual({ success: false, downloadsQueued: 0, error: "Cancelled by user" });

        expect(clear).not.toHaveBeenCalled();
        expect(await weeks()).toEqual([]);
    } finally {
        await queueWeeklyJob(USER); // clears the mark
        await (await discoverQueue.getJob(weeklyJobId(USER)))?.remove();
    }
});

describe("starting the week's downloads", () => {
    it("starts none that the week's cancel reached while it waited its turn", async () => {
        // The spy sits on the instance; its class still has the real one.
        const realAcquire = Object.getPrototypeOf(acquisitionService).acquireAlbum.bind(acquisitionService);
        let weekCancelled!: () => void;
        const cancelled = new Promise<void>((resolve) => { weekCancelled = resolve; });
        const answers: unknown[] = [];
        // The first album starts; the cancel lands while the second waits for a slot in the album queue.
        acquire.mockImplementationOnce((async (_request: unknown, context: { existingJobId: string; discoveryBatchId: string }) => {
            await downloadJobs.start(context.existingJobId, { correlationId: randomUUID(), lidarrAlbumId: 7 });
            const week = await prisma.downloadJob.findMany({ where: { discoveryBatchId: context.discoveryBatchId } });
            await downloadJobs.cancel(week);
            weekCancelled();
            return { success: true, source: "lidarr" };
        }) as never).mockImplementationOnce((async (request: never, context: never) => {
            await cancelled;
            const answer = realAcquire(request, context);
            answers.push(await answer.catch((error: Error) => error.message));
            return answer;
        }) as never);

        const made = await run(randomUUID());

        expect(answers).toEqual([expect.objectContaining({ success: false, stopped: true })]);
        expect(made).toMatchObject({ success: true, downloadsQueued: 1 });
        const jobs = await prisma.downloadJob.findMany({ where: { userId: USER } });
        expect(jobs.map((job) => [job.status, job.error])).toEqual([
            ["failed", "Cancelled by user"],
            ["failed", "Cancelled by user"],
        ]);
    });
});

describe("making the week", () => {
    it("clears an earlier failure notice once the week is made, though starting its downloads then fails", async () => {
        await notificationService.create({
            userId: USER, type: "error", title: "Discover Weekly was not made", message: "earlier",
            groupKey: "discover-generation-failed",
        });

        await firstTryThrowsAfterMaking(randomUUID());

        expect(await prisma.notification.findMany({ where: { userId: USER } })).toEqual([]);
    });

    it("leaves an earlier failure notice it could not clear to its rerun, which clears it", async () => {
        await notificationService.create({
            userId: USER, type: "error", title: "Discover Weekly was not made", message: "earlier",
            groupKey: "discover-generation-failed",
        });
        jest.spyOn(notificationService, "resolveDiscoverGenerationFailed").mockRejectedValueOnce(new Error("database blip"));
        const generationId = randomUUID();
        await expect(run(generationId)).rejects.toThrow("database blip");

        await run(generationId);

        expect(await prisma.notification.findMany({ where: { userId: USER } })).toEqual([]);
        expect(startedJobs()).toHaveLength(2);
    });

    it("leaves no earlier failure notice it could not clear behind a week that ended before its rerun", async () => {
        await notificationService.create({
            userId: USER, type: "error", title: "Discover Weekly was not made", message: "earlier",
            groupKey: "discover-generation-failed",
        });
        jest.spyOn(notificationService, "resolveDiscoverGenerationFailed").mockRejectedValueOnce(new Error("database blip"));
        const generationId = randomUUID();
        await expect(run(generationId)).rejects.toThrow("database blip");
        const [week] = await weeks();
        await prisma.discoveryBatch.update({ where: { id: week.id }, data: { status: "failed" } });

        await run(generationId);

        expect(await prisma.notification.findMany({ where: { userId: USER } })).toEqual([]);
    });
});

describe("a generation that cannot succeed by trying again", () => {
    it.each([
        ["Discover is turned off", async () => {
            await prisma.userDiscoverConfig.update({ where: { userId: USER }, data: { enabled: false } });
        }, "Discover Weekly is turned off in your Discover settings"],
        ["there are no seed artists", async () => {
            seeds.mockResolvedValue([]);
        }, "Discover needs some listening history to pick from. Play music from your library, then try again"],
        ["the music sources answered with nothing new", async () => {
            recommendFromSources(async () => []);
        }, "No new albums were found from your listening history. Try again after more listening"],
    ])("is final, with its reason for the person, when %s", async (_why, arrange, reason) => {
        await arrange();

        const failure = await run(randomUUID()).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(UnrecoverableError);
        expect((failure as Error).message).toBe(reason);
        expect(await weeks()).toEqual([]);
    });

    it("is final when no download source is set up, held until a setting changes, with last week left as it was", async () => {
        hasSource.mockResolvedValue(false);

        const failure = await run(randomUUID()).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(GenerationRefused);
        expect(failure).toMatchObject({
            message: "Discover has nowhere to download albums from: an admin needs to set up Soulseek or Lidarr in settings",
            standing: true,
        });
        expect(clear).not.toHaveBeenCalled();
        expect(await weeks()).toEqual([]);
    });

    it("is tried again, clearing nothing, when it could not read whether a download source is set up", async () => {
        const blip = new Error("Can't reach database server");
        hasSource.mockRejectedValue(blip);

        expect(await run(randomUUID()).catch((error: unknown) => error)).toBe(blip);
        expect(clear).not.toHaveBeenCalled();
    });
});

it("is final when MusicBrainz refused every album question in a way asking again cannot change", async () => {
    recommendFromSources(async () => [{ name: `zz unheard artist ${randomUUID()}`, mbid: randomUUID(), match: 0.5, url: "" }]);
    const releaseGroups = jest.spyOn(musicBrainzService, "getReleaseGroups").mockResolvedValue(
        permanent("HTTP_400", "Invalid mbid") as never,
    );

    const failure = await run(randomUUID()).catch((error: unknown) => error);

    expect(releaseGroups).toHaveBeenCalled();
    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).toBe("No new albums were found from your listening history. Try again after more listening");
});

it("a generation cancelled while it looks up albums stops there, asking no more and making no week", async () => {
    recommendFromSources(async () => [1, 2, 3].map((n) => (
        { name: `zz unheard artist ${n} ${randomUUID()}`, mbid: randomUUID(), match: 0.5, url: "" }
    )));
    const releaseGroups = jest.spyOn(musicBrainzService, "getReleaseGroups").mockImplementation((async () => {
        await cancelWeeklyJob(USER);
        return absent();
    }) as never);
    try {
        expect(await run(randomUUID())).toEqual({ success: false, downloadsQueued: 0, error: "Cancelled by user" });

        expect(releaseGroups).toHaveBeenCalledTimes(1);
        expect(await weeks()).toEqual([]);
    } finally {
        await queueWeeklyJob(USER); // clears the mark
        await (await discoverQueue.getJob(weeklyJobId(USER)))?.remove();
    }
});

describe("a generation that found nothing because a music source did not answer", () => {
    const SOURCES_DOWN = "Discover's music sources (ListenBrainz, Deezer, MusicBrainz) did not answer. Try again later";
    const oneUnheardArtist = () =>
        recommendFromSources(async () => [{ name: `zz unheard artist ${randomUUID()}`, mbid: randomUUID(), match: 0.5, url: "" }]);
    /** One unheard artist whose one album MusicBrainz lists, its details answering `details`. */
    const oneUnheardAlbum = (details: unknown) => {
        oneUnheardArtist();
        const id = randomUUID();
        jest.spyOn(musicBrainzService, "getReleaseGroups").mockResolvedValue(answered([{ id, title: "zz unheard" }]) as never);
        jest.spyOn(musicBrainzService, "getAlbumDetails").mockResolvedValue(details as never);
        return id;
    };

    it.each<[string, () => void]>([
        ["a source failed", () => recommendFromSources(async () => { throw new Error("socket hang up"); })],
        ...["HTTP_401", "HTTP_403"].map((code) => [`MusicBrainz refused Kima itself (${code})`, () => {
            oneUnheardArtist();
            jest.spyOn(musicBrainzService, "getReleaseGroups").mockResolvedValue(permanent(code, "Refused") as never);
        }] as [string, () => void]),
        ["MusicBrainz's album lookup timed out", () => {
            oneUnheardAlbum(transient("ETIMEDOUT", "timeout"));
        }],
        ["the library could not be read while an album was checked", () => {
            const id = oneUnheardAlbum(answered({ id: "", title: "zz unheard", artistName: "zz", trackCount: 10, primaryType: "Album" }));
            jest.spyOn(discoverySeeding, "isAlbumOwned").mockImplementation((async (mbid: string) => {
                if (mbid === id) throw new Error("Can't reach database server");
                return false;
            }) as never);
        }],
        ["ListenBrainz is paused", () => {
            recommendFromSources(async () => []);
            jest.spyOn(sourcePauseController, "isPaused").mockImplementation((async (source: string) => source === "listenbrainz") as never);
        }],
    ])("is tried again, with its reason for the person, when %s", async (_why, arrange) => {
        arrange();

        const failure = await run(randomUUID()).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(UnrecoverableError);
        expect((failure as Error).message).toBe(SOURCES_DOWN);
        expect(failureReason(failure)).toBe(SOURCES_DOWN);
        expect(await weeks()).toEqual([]);
    });
});
