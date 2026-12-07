/**
 * An import whose preview cannot be kept for its worker, or that cannot be queued, is failed at once, with its reason:
 * the worker would only throw "Preview not found" later, or never run it. The person is told once, as for any failed
 * import. Real database and Redis; the queue is stubbed so a queued import can be seen.
 */
const mockQueueAdd = jest.fn();
jest.mock("../../workers/queues", () => ({ importQueue: { add: (...args: unknown[]) => mockQueueAdd(...args) } }));

import { prisma } from "../../utils/db";
import { redisClient, waitForRedisReady } from "../../utils/redis";
import { playlistImportService } from "../playlistImport";
import { notificationService } from "../notificationService";
import { eventBus, type SSEEvent } from "../eventBus";
import * as downloadJobs from "../downloads/jobs";
import * as jobState from "../playlistImport/jobState";
import * as reading from "../playlistImport/reading";
import { distributedLock } from "../../utils/distributedLock";
import { LockUnavailableError } from "../../utils/lockErrors";
import { logger } from "../../utils/logger";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const USER = "zz-keep-preview-user";
const OTHER_USER = "zz-keep-preview-other";
const USERS = [USER, OTHER_USER];
const preview = {
    playlist: { id: "90210", name: "Road trip", description: null, owner: "x", imageUrl: null, trackCount: 1 },
    matchedTracks: [],
    albumsToDownload: [],
    summary: { total: 1, inLibrary: 0, downloadable: 0, notFound: 1 },
} as never;

let notifyFailed: jest.SpyInstance;
let heard: SSEEvent[];
let stop: () => void;

beforeAll(async () => {
    await waitForRedisReady();
    await prisma.user.deleteMany({ where: { id: { in: USERS } } });
    await prisma.user.createMany({
        data: USERS.map((id) => ({ id, username: id, passwordHash: "x", role: "user", tokenVersion: 0 })),
    });
});

beforeEach(() => {
    mockQueueAdd.mockReset();
    notifyFailed = jest.spyOn(notificationService, "notifyImportFailed").mockResolvedValue(undefined as never);
    heard = [];
    stop = eventBus.subscribe(USER, { send: (event) => (heard.push(event), true) });
});

afterEach(async () => {
    stop();
    jest.restoreAllMocks();
    await downloadJobs.whenIdle();
    const jobs = await prisma.spotifyImportJob.findMany({ where: { userId: { in: USERS } }, select: { id: true } });
    await Promise.all(jobs.map(({ id }) => redisClient.del(`import:job:${id}`, `import:preview:${id}`)));
    await prisma.spotifyImportJob.deleteMany({ where: { userId: { in: USERS } } });
    const made = await Promise.all(USERS.map((id) => redisClient.keys(`import-quick:${id}:*`)));
    if (made.flat().length > 0) await redisClient.del(...made.flat());
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: USERS } } });
    await closeEngineConnections();
});

/** Redis refuses only the write of the preview. */
const previewWriteFails = () => {
    const real = redisClient.setex.bind(redisClient);
    jest.spyOn(redisClient, "setex").mockImplementation(((key: string, ...rest: unknown[]) =>
        key.startsWith("import:preview:") ? Promise.reject(new Error("redis down")) : (real as any)(key, ...rest)) as never);
};

it("queues an import whose preview was kept", async () => {
    const job = await playlistImportService.startImport(USER, "90210", "Road trip", [], preview);

    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(await redisClient.get(`import:preview:${job.id}`)).not.toBeNull();
    expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("pending");
});

it("counts and queues an album chosen twice once, and a song on both its editions once", async () => {
    const song = (title: string) => ({ title, artist: "Someone" });
    const editions = { ...(preview as object), albumsToDownload: [
        { albumMbid: "mbid-a", spotifyAlbumId: "sp-a", albumName: "A", tracksNeeded: [song("One"), song("Two")] },
        { albumMbid: "mbid-a", spotifyAlbumId: "sp-a-deluxe", albumName: "A (deluxe)", tracksNeeded: [song("One"), song("Bonus")] },
    ] } as never;
    const job = await playlistImportService.startImport(USER, "90210", "Road trip", ["mbid-a", "mbid-a"], editions);

    expect(job.albumsTotal).toBe(1);
    expect(job.tracksDownloadable).toBe(3);
    expect(mockQueueAdd.mock.calls[0][1].albumMbidsToDownload).toEqual(["mbid-a"]);
});

it("fails an import at once, with a reason, when its preview cannot be kept, and does not queue it", async () => {
    previewWriteFails();

    const job = await playlistImportService.startImport(USER, "90210", "Road trip", [], preview);
    await downloadJobs.whenIdle();

    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(job.status).toBe("failed");
    expect(job.error).toEqual(expect.stringContaining("preview"));
    const row = await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.status).toBe("failed");
    expect(row.error).toBe(job.error);
    expect(notifyFailed).toHaveBeenCalledTimes(1);
    // The page heard the import start, then fail, once.
    const statuses = heard.map((e) => (e.payload as { status: string }).status);
    expect(statuses[statuses.length - 1]).toBe("failed");
    expect(statuses.filter((s) => s === "failed")).toHaveLength(1);
});

it("fails an import at once, and tells the person once, when it cannot be queued", async () => {
    mockQueueAdd.mockRejectedValue(new Error("queue down"));

    const job = await playlistImportService.startImport(USER, "90210", "Road trip", [], preview);
    await downloadJobs.whenIdle();

    expect(job.status).toBe("failed");
    expect(job.error).toEqual(expect.stringContaining("queued"));
    expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("failed");
    expect(notifyFailed).toHaveBeenCalledTimes(1);
});

it("fails a quick import at once, and tells the person once, when it cannot be queued, so the link can be tried again", async () => {
    const link = "https://www.deezer.com/playlist/90210";
    mockQueueAdd.mockRejectedValueOnce(new Error("queue down"));

    const refused = await playlistImportService.quickImport(link, USER, "Road trip");
    await downloadJobs.whenIdle();

    expect(refused).toEqual({ jobId: expect.any(String), status: "failed", message: expect.stringContaining("queued") });
    expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: refused.jobId } })).status).toBe("failed");
    expect(notifyFailed).toHaveBeenCalledTimes(1);

    const retried = await playlistImportService.quickImport(link, USER, "Road trip");
    expect(retried.jobId).not.toBe(refused.jobId);
    expect(retried.status).toBe("pending");
    expect(mockQueueAdd).toHaveBeenCalledTimes(2);
});

it("starts a quick import with the site's own name for the list when the name cannot be fetched, and logs why", async () => {
    const debug = jest.spyOn(logger, "debug").mockImplementation(() => {});
    jest.spyOn(reading, "musicLinkName").mockRejectedValue(new Error("deezer is down"));

    const started = await playlistImportService.quickImport("https://www.deezer.com/playlist/90213", USER);

    expect(started.status).toBe("pending");
    expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: started.jobId } })).playlistName).toBe("Deezer Playlist");
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("Could not fetch the playlist name of https://www.deezer.com/playlist/90213: deezer is down"));
});

it("counts a preview it cannot read as not made yet, and logs why", async () => {
    const debug = jest.spyOn(logger, "debug").mockImplementation(() => {});
    jest.spyOn(redisClient, "get").mockRejectedValue(new Error("redis down"));

    await expect(playlistImportService.getPreviewResult("zz-keep-preview-job")).resolves.toBeNull();

    expect(debug).toHaveBeenCalledWith(expect.stringContaining("Could not read preview job zz-keep-preview-job: redis down"));
});

it.each(["ECONNRESET", "ENOTFOUND", "EHOSTUNREACH"])("tells a preview that failed on %s to try again in a moment", async (code) => {
    expectLog("error");
    jest.spyOn(reading, "readMusicLink").mockRejectedValue(Object.assign(new Error(`socket ${code}`), { code }));

    const { jobId } = await playlistImportService.startPreviewJob("https://www.deezer.com/playlist/90214", USER);
    let result = await playlistImportService.getPreviewResult(jobId);
    for (let waited = 0; result?.status !== "failed" && waited < 50; waited++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        result = await playlistImportService.getPreviewResult(jobId);
    }

    expect(result).toMatchObject({ status: "failed", error: "Service temporarily unavailable. Please try again in a moment." });
});

describe("a start whose failure cannot be written", () => {
    /** Postgres refuses the next field write, the failure move's. */
    const failureWriteRefused = () =>
        jest.spyOn(prisma.spotifyImportJob, "updateMany").mockRejectedValueOnce(new Error("database down"));
    /** The guard's own line, not the queue refusal's, which also names the job. */
    const loggedFor = (spy: jest.SpyInstance, jobId: string) =>
        spy.mock.calls.some(([line]) => String(line).includes(jobId) && String(line).includes("could not record"));
    const rowStatus = async (id: string) => (await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id } })).status;

    it("still answers failed, with the queue reason, when the import cannot be queued", async () => {
        mockQueueAdd.mockRejectedValue(new Error("queue down"));
        failureWriteRefused();
        const logged = jest.spyOn(logger, "error");

        const job = await playlistImportService.startImport(USER, "90210", "Road trip", [], preview);
        await downloadJobs.whenIdle();

        expect(job.status).toBe("failed");
        expect(job.error).toEqual(expect.stringContaining("queued"));
        expect(await rowStatus(job.id)).toBe("pending");
        expect(notifyFailed).not.toHaveBeenCalled();
        expect(loggedFor(logged, job.id)).toBe(true);
    });

    it("still answers failed, with the preview reason, when the preview cannot be kept", async () => {
        previewWriteFails();
        failureWriteRefused();
        const logged = jest.spyOn(logger, "error");

        const job = await playlistImportService.startImport(USER, "90210", "Road trip", [], preview);
        await downloadJobs.whenIdle();

        expect(mockQueueAdd).not.toHaveBeenCalled();
        expect(job.status).toBe("failed");
        expect(job.error).toEqual(expect.stringContaining("preview"));
        expect(await rowStatus(job.id)).toBe("pending");
        expect(notifyFailed).not.toHaveBeenCalled();
        expect(loggedFor(logged, job.id)).toBe(true);
    });

    it("still answers a quick import failed, with the queue reason, when it cannot be queued", async () => {
        mockQueueAdd.mockRejectedValue(new Error("queue down"));
        failureWriteRefused();
        const logged = jest.spyOn(logger, "error");

        const refused = await playlistImportService.quickImport("https://www.deezer.com/playlist/90212", USER, "Road trip");
        await downloadJobs.whenIdle();

        expect(refused).toEqual({ jobId: expect.any(String), status: "failed", message: expect.stringContaining("queued") });
        expect(await rowStatus(refused.jobId)).toBe("pending");
        expect(notifyFailed).not.toHaveBeenCalled();
        expect(loggedFor(logged, refused.jobId)).toBe(true);
    });

    it("answers a quick import that waited on the lock failed too", async () => {
        // The refusal is slow, so the second call waits on the first one's lock.
        mockQueueAdd.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error("queue down")), 600)));
        failureWriteRefused();
        const link = "https://www.deezer.com/playlist/90213";

        const [first, second] = await Promise.all([
            playlistImportService.quickImport(link, USER, "Road trip"),
            playlistImportService.quickImport(link, USER, "Road trip"),
        ]);
        await downloadJobs.whenIdle();

        const failed = { jobId: first.jobId, status: "failed", message: expect.stringContaining("queued") };
        expect(first).toEqual(failed);
        expect(second).toEqual(failed);
        expect(await rowStatus(first.jobId)).toBe("pending");
        expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    });
});

describe("two quick imports of one link at once", () => {
    const link = "https://www.deezer.com/playlist/90211";

    /** Each save of a job waits a moment first, so a second call lands between the first one's check and its save. */
    const slowSaves = () => {
        const real = jobState.saveImportJob;
        jest.spyOn(jobState, "saveImportJob").mockImplementation(async (job) => {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return real(job);
        });
    };
    const jobsOnLink = (userId: string) =>
        prisma.spotifyImportJob.findMany({ where: { userId, sourceUrl: "www.deezer.com/playlist/90211" } });

    it("start one import, and the second answers the first's job", async () => {
        mockQueueAdd.mockResolvedValue(undefined);
        slowSaves();

        const [first, second] = await Promise.all([
            playlistImportService.quickImport(link, USER, "Road trip"),
            playlistImportService.quickImport(link, USER, "Road trip"),
        ]);

        expect(second.jobId).toBe(first.jobId);
        expect(first.status).toBe("pending");
        expect(await jobsOnLink(USER)).toHaveLength(1);
        expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    });

    it("both answer the one failed job, told once, when it cannot be queued", async () => {
        // The refusal is slow, so the second call looks while the job is still pending.
        mockQueueAdd.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error("queue down")), 600)));
        slowSaves();

        const [first, second] = await Promise.all([
            playlistImportService.quickImport(link, USER, "Road trip"),
            playlistImportService.quickImport(link, USER, "Road trip"),
        ]);
        await downloadJobs.whenIdle();

        const failed = { jobId: first.jobId, status: "failed", message: expect.stringContaining("queued") };
        expect(first).toEqual(failed);
        expect(second).toEqual(failed);
        const rows = await jobsOnLink(USER);
        expect(rows.map((r) => r.status)).toEqual(["failed"]);
        expect(notifyFailed).toHaveBeenCalledTimes(1);
    });

    it("are kept apart for two people", async () => {
        mockQueueAdd.mockResolvedValue(undefined);
        slowSaves();

        const [mine, theirs] = await Promise.all([
            playlistImportService.quickImport(link, USER, "Road trip"),
            playlistImportService.quickImport(link, OTHER_USER, "Road trip"),
        ]);

        expect(theirs.jobId).not.toBe(mine.jobId);
        expect(await jobsOnLink(USER)).toHaveLength(1);
        expect(await jobsOnLink(OTHER_USER)).toHaveLength(1);
        expect(mockQueueAdd).toHaveBeenCalledTimes(2);
    });

    it("still start an import, under no lock, when Redis cannot be asked for one", async () => {
        mockQueueAdd.mockResolvedValue(undefined);
        const withLock = jest.spyOn(distributedLock, "withLock").mockRejectedValue(new LockUnavailableError("x"));

        const started = await playlistImportService.quickImport(link, USER, "Road trip");

        expect(withLock).toHaveBeenCalled();
        expect(started.status).toBe("pending");
        expect(await jobsOnLink(USER)).toHaveLength(1);
        expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    });

    it("never answer an earlier failure when the first call makes no job", async () => {
        mockQueueAdd.mockRejectedValueOnce(new Error("queue down"));
        const earlier = await playlistImportService.quickImport(link, USER, "Road trip");
        await downloadJobs.whenIdle();
        expect(earlier.status).toBe("failed");
        jest.spyOn(jobState, "saveImportJob").mockImplementation(async () => {
            await new Promise((resolve) => setTimeout(resolve, 300));
            throw new Error("database down");
        });

        const [first, second] = await Promise.allSettled([
            playlistImportService.quickImport(link, USER, "Road trip"),
            playlistImportService.quickImport(link, USER, "Road trip"),
        ]);

        expect(first.status).toBe("rejected");
        expect(second.status).toBe("rejected");
    });
});
