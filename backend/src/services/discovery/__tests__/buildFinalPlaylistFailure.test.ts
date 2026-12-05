/**
 * buildFinalPlaylist ends the week through the one failed-week move when the playlist transaction throws: failed with
 * its message, the owner told once, and the artists nothing keeps removed. The fixture holds a Discover song so the
 * build reaches the transaction. A throw from the reads before it ends the week the same way. A store that commits
 * but whose reply is lost still ends the week completed. An artist pass that throws leaves the queue cleanup to run.
 * Real database; the batch's status and message are checked.
 */
import { discoverWeeklyService } from "../../discoverWeekly";
import { prisma } from "../../../utils/db";
import { eventBus } from "../../eventBus";
import { discoverBuildFixtures } from "../../../__tests__/helpers/discoverBuildFixtures";

// getSeedArtists returns [] so only the popular fallback runs.
jest.mock("../../discovery", () => ({
    discoveryBatchLogger: { info: jest.fn(), error: jest.fn() },
    discoverySeeding: { getSeedArtists: jest.fn().mockResolvedValue([]) },
    discoveryAlbumLifecycle: { processBeforeGeneration: jest.fn() },
}));

// cleanupFailedArtists reads lidarrService.readDiscoveryTaggedArtists after the catch
// and cleanupOrphanedLidarrQueue calls getSystemSettings. Both run on every
// buildFinalPlaylist exit path, so stub them to no-op/empty.
jest.mock("../../lidarr", () => ({
    // simpleDownloadManager reads Lidarr's failure labels when it loads, so the real exports stay.
    ...jest.requireActual("../../lidarr"),
    lidarrService: {
        readDiscoveryTaggedArtists: jest.fn().mockResolvedValue([]),
    },
}));
jest.mock("../../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn().mockResolvedValue(null),
}));

// eventBus.emit fires after the catch; stubbed to leave the real channel alone.
jest.mock("../../eventBus", () => ({
    eventBus: { emit: jest.fn() },
}));

// Import-time-only heavy deps (BullMQ queues instantiate at module load,
// the musicbrainz/acquisition chain pulls network clients). Stub so the module
// graph loads without opening Redis/HTTP handles.
jest.mock("../../../workers/queues", () => ({
    scanQueue: { add: jest.fn() },
    discoverQueue: { add: jest.fn() },
}));
jest.mock("../../musicbrainz", () => ({ musicBrainzService: {} }));
jest.mock("../../acquisitionService", () => ({ acquisitionService: {} }));
jest.mock("../../discoveryLogger", () => ({
    discoveryLogger: { info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../artistCountsService", () => ({
    updateArtistCounts: jest.fn(),
}));

const P = "zz-buildFail-";
const fx = discoverBuildFixtures(P);

/**
 * A scanning batch whose one completed job has a matching Discover song, so the build reaches the playlist transaction.
 */
async function arrangeBatchWithOneAlbum(batchId: string) {
    await fx.seedScanningBatch(batchId, [
        { artistName: "Test Artist", albumTitle: "Test Album", albumMbid: "mbid-123" },
    ]);
    await fx.seedDiscoverSong(batchId, { artistName: "Test Artist", albumTitle: "Test Album", rgMbid: "mbid-123" });
}

const failTransaction = (message: string) =>
    jest.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error(message) as never);

const endings = () =>
    (eventBus.emit as jest.Mock).mock.calls
        .map(([event]: any) => event)
        .filter((event) => event.type === "discover:complete");

function spyCleanups() {
    const service = discoverWeeklyService as any;
    return {
        artists: jest.spyOn(service, "cleanupFailedArtists"),
        queue: jest.spyOn(service, "cleanupOrphanedLidarrQueue"),
    };
}

describe("buildFinalPlaylist failure handling", () => {
    beforeAll(fx.wipe);
    afterAll(fx.wipe);
    beforeEach(async () => {
        jest.restoreAllMocks();
        (eventBus.emit as jest.Mock).mockClear();
        await fx.wipe();
    });

    it("marks the batch failed when the playlist transaction throws, not through the no-tracks exit", async () => {
        const id = `${P}batch-1`;
        await arrangeBatchWithOneAlbum(id);
        failTransaction("constraint violation");

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.errorMessage).toContain("Playlist build failed");
        expect(batch?.errorMessage).not.toBe("No tracks found after scan");
    });

    it("sets completedAt so the failed batch is a terminal state", async () => {
        const id = `${P}batch-terminal`;
        await arrangeBatchWithOneAlbum(id);
        failTransaction("constraint violation");

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.completedAt).toBeInstanceOf(Date);
    });

    it("tells the owner once, with the failed-week ending, when the build transaction throws", async () => {
        const id = `${P}batch-ending`;
        await arrangeBatchWithOneAlbum(id);
        failTransaction("constraint violation");

        await discoverWeeklyService.buildFinalPlaylist(id);

        const endings = (eventBus.emit as jest.Mock).mock.calls
            .map(([event]: any) => event)
            .filter((event) => event.type === "discover:complete" && event.payload.status === "failed");
        expect(endings).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "failed" } },
        ]);
    });

    it("never marks the batch completed once the build transaction has thrown, and records the failure once", async () => {
        const id = `${P}batch-once`;
        await arrangeBatchWithOneAlbum(id);
        failTransaction("constraint violation");

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.finalSongCount).toBe(0);
        // one write moved it from scanning: version 0 -> 1
        expect(batch?.version).toBe(1);
        expect(await prisma.discoveryAlbum.count({ where: { userId: fx.userId } })).toBe(0);
    });

    it("includes the transaction's error message in the failure reason", async () => {
        const id = `${P}batch-2`;
        await arrangeBatchWithOneAlbum(id);
        failTransaction("P2002 unique constraint failed");

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.errorMessage).toContain("P2002 unique constraint failed");
    });

    // Each read the build makes before its transaction: the finished downloads, the album songs, the owner's settings.
    it.each([
        ["finished downloads", () => jest.spyOn(prisma.downloadJob, "findMany")],
        ["album songs", () => jest.spyOn(discoverWeeklyService as any, "discoverAlbumTracks")],
        ["Discover settings", () => jest.spyOn(prisma.userDiscoverConfig, "findUnique")],
    ])("fails the week, telling the owner once and cleaning up, when the %s read throws", async (read, spyRead) => {
        const id = `${P}batch-read-${read.replaceAll(" ", "-")}`;
        await arrangeBatchWithOneAlbum(id);
        (spyRead() as jest.SpyInstance).mockRejectedValueOnce(new Error("read lost"));
        const cleanups = spyCleanups();

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.errorMessage).toBe("Playlist build failed: read lost");
        expect(batch?.completedAt).toBeInstanceOf(Date);
        expect(endings()).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "failed" } },
        ]);
        expect(cleanups.artists).toHaveBeenCalledTimes(1);
        expect(cleanups.queue).toHaveBeenCalledTimes(1);
    });

    it("still clears the week's Lidarr queue when the artist pass throws, and the week stays completed", async () => {
        const id = `${P}batch-artists-throw`;
        await arrangeBatchWithOneAlbum(id);
        const cleanups = spyCleanups();
        cleanups.artists.mockRejectedValueOnce(new Error("lock lost"));

        await expect(discoverWeeklyService.buildFinalPlaylist(id)).resolves.toBeUndefined();

        expect((await fx.batch(id))?.status).toBe("completed");
        expect(endings()).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "completed" } },
        ]);
        expect(cleanups.queue).toHaveBeenCalledTimes(1);
    });

    it("ends the week as completed, once, when the store commits but its reply is lost", async () => {
        const id = `${P}batch-reply-lost`;
        await arrangeBatchWithOneAlbum(id);
        const realTransaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
        jest.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: unknown[]) => {
            await realTransaction(...args);
            throw new Error("connection reset");
        }) as never);
        const cleanups = spyCleanups();

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("completed");
        expect(batch?.errorMessage).toBeNull();
        expect(batch?.finalSongCount).toBe(1);
        const albums = await prisma.discoveryAlbum.findMany({ where: { userId: fx.userId }, include: { tracks: true } });
        expect(albums.flatMap((album) => album.tracks.map((t) => t.trackId))).toEqual([`${id}-t1`]);
        expect(endings()).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "completed" } },
        ]);
        expect(cleanups.artists).toHaveBeenCalledTimes(1);
        expect(cleanups.queue).toHaveBeenCalledTimes(1);
    });

    it("a batch with no tracks fails with its own message, not the transaction failure's", async () => {
        const id = `${P}batch-3`;
        await fx.seedScanningBatch(id, []);

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.errorMessage).toBe("No tracks found after scan");
    });

    it("completes the batch, with its album and song stored, when the transaction succeeds", async () => {
        const id = `${P}batch-4`;
        await arrangeBatchWithOneAlbum(id);

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("completed");
        expect(batch?.errorMessage).toBeNull();
        expect(batch?.finalSongCount).toBe(1);
        const albums = await prisma.discoveryAlbum.findMany({ where: { userId: fx.userId }, include: { tracks: true } });
        expect(albums).toHaveLength(1);
        expect(albums[0].rgMbid).toBe("mbid-123");
        expect(albums[0].tracks.map((t) => t.trackId)).toEqual([`${id}-t1`]);
    });
});
