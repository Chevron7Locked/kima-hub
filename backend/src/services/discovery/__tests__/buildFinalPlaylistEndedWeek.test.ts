/**
 * buildFinalPlaylist ends a Discover week only while the week is still running when its ending write lands. A week
 * the failed-week ending (`failBatch`) took mid-build keeps its reason: the build stores no albums, tells no one and
 * runs no cleanup. A `failBatch` reaching the row while the build's transaction holds it finds the week completed.
 * A completed write that does not land fails the week, storing nothing. A week deleted mid-build gets nothing.
 * Real database; the batch row, the stored albums, the events and the two cleanups are what is checked.
 */
import { discoverWeeklyService } from "../../discoverWeekly";
import { prisma } from "../../../utils/db";
import { eventBus } from "../../eventBus";
import { discoveryBatchLogger } from "../../discovery";
import { lidarrService } from "../../lidarr";
import * as systemSettings from "../../../utils/systemSettings";
import * as artistCounts from "../../artistCountsService";
import { scanQueue, discoverQueue } from "../../../workers/queues";
import { closeQueue } from "../../../__tests__/helpers/closeQueue";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";
import { discoverBuildFixtures } from "../../../__tests__/helpers/discoverBuildFixtures";
import * as batchUpdate from "../optimisticBatchUpdate";
import { untilLockWait } from "../../../__tests__/helpers/lockWait";

let emit: jest.SpyInstance;

/** What the build reaches outside the database: Lidarr, the settings, the batch's log, the queues and the counts. */
function stubOutsideCalls() {
    emit = jest.spyOn(eventBus, "emit").mockImplementation(() => undefined);
    jest.spyOn(discoveryBatchLogger, "info").mockResolvedValue(undefined as never);
    jest.spyOn(discoveryBatchLogger, "error").mockResolvedValue(undefined as never);
    jest.spyOn(lidarrService, "readDiscoveryTaggedArtists").mockResolvedValue([] as never);
    jest.spyOn(systemSettings, "getSystemSettings").mockResolvedValue(null as never);
    jest.spyOn(artistCounts, "updateArtistCounts").mockResolvedValue(undefined as never);
    jest.spyOn(scanQueue, "add").mockResolvedValue(undefined as never);
    jest.spyOn(discoverQueue, "add").mockResolvedValue(undefined as never);
}

const P = "zz-buildEnded-";
const fx = discoverBuildFixtures(P);
const CANCELLED = "Cancelled by user";

async function arrangeBatchWithOneAlbum(batchId: string) {
    await fx.seedScanningBatch(batchId, [
        { artistName: "Test Artist", albumTitle: "Test Album", albumMbid: "mbid-ended" },
    ]);
    await fx.seedDiscoverSong(batchId, { artistName: "Test Artist", albumTitle: "Test Album", rgMbid: "mbid-ended" });
}

/**
 * The week is cancelled from the album-song lookup, after the build's entry read and before its transaction;
 * `afterCancel` runs once the cancel has taken the week.
 */
function cancelDuringTrackLookup(batchId: string, afterCancel: () => void = () => {}) {
    const service = discoverWeeklyService as any;
    const lookup = service.discoverAlbumTracks.bind(service);
    jest.spyOn(service, "discoverAlbumTracks").mockImplementationOnce(async (criteria: unknown) => {
        expect(await discoverWeeklyService.failBatch(batchId, CANCELLED)).toBe(true);
        afterCancel();
        return lookup(criteria);
    });
}

/** Runs `before` at the build transaction's first album write, then lets the write through. */
function buildWithFirstAlbumWrite(before: () => Promise<void>) {
    const transaction = prisma.$transaction.bind(prisma) as any;
    jest.spyOn(prisma, "$transaction").mockImplementationOnce(((build: any, options: any) =>
        transaction((tx: any) => {
            let first = true;
            const albums = new Proxy(tx.discoveryAlbum, {
                get: (target, key) => key !== "upsert" ? target[key] : async (args: unknown) => {
                    if (first) { first = false; await before(); }
                    return target.upsert(args);
                },
            });
            return build(new Proxy(tx, { get: (target, key) => key === "discoveryAlbum" ? albums : target[key] }));
        }, options)) as any);
}

function spyCleanups() {
    const service = discoverWeeklyService as any;
    return {
        artists: jest.spyOn(service, "cleanupFailedArtists"),
        queue: jest.spyOn(service, "cleanupOrphanedLidarrQueue"),
    };
}

const endings = () =>
    emit.mock.calls
        .map(([event]: any) => event)
        .filter((event) => event.type === "discover:complete");

describe("buildFinalPlaylist on a week that ended while it built", () => {
    beforeAll(fx.wipe);
    afterAll(async () => {
        jest.restoreAllMocks();
        await fx.wipe();
        await closeQueue(scanQueue);
        await closeQueue(discoverQueue);
        await closeEngineConnections();
    });
    beforeEach(async () => {
        jest.restoreAllMocks();
        stubOutsideCalls();
        await fx.wipe();
    });

    it("leaves a week cancelled mid-build failed with its reason, stores nothing and tells no one again", async () => {
        const id = `${P}cancelled`;
        await arrangeBatchWithOneAlbum(id);
        cancelDuringTrackLookup(id);
        const cleanups = spyCleanups();

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.errorMessage).toBe(CANCELLED);
        expect(batch?.finalSongCount).toBe(0);
        expect(await prisma.discoveryAlbum.count({ where: { userId: fx.userId } })).toBe(0);
        expect(await prisma.discoveryTrack.count({ where: { trackId: `${id}-t1` } })).toBe(0);
        // the one ending is the cancel's own
        expect(endings()).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "failed" } },
        ]);
        expect(cleanups.artists).toHaveBeenCalledTimes(1);
        expect(cleanups.queue).not.toHaveBeenCalled();
    });

    it("keeps a cancelled week's reason when the build's transaction throws, and adds no ending of its own", async () => {
        const id = `${P}cancelled-throw`;
        await arrangeBatchWithOneAlbum(id);
        // armed after the cancel, so only the build's transaction throws
        cancelDuringTrackLookup(id, () => {
            jest.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("constraint violation") as never);
        });
        const cleanups = spyCleanups();

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.errorMessage).toBe(CANCELLED);
        expect(endings()).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "failed" } },
        ]);
        expect(cleanups.artists).toHaveBeenCalledTimes(1);
        expect(cleanups.queue).not.toHaveBeenCalled();
    });

    // The lock read finds no week; the completed write would also miss it, so either guard alone passes this.
    it("stores nothing and tells no one when the week is deleted mid-build", async () => {
        const id = `${P}deleted`;
        await arrangeBatchWithOneAlbum(id);
        const service = discoverWeeklyService as any;
        const lookup = service.discoverAlbumTracks.bind(service);
        jest.spyOn(service, "discoverAlbumTracks").mockImplementationOnce(async (criteria: unknown) => {
            await prisma.downloadJob.deleteMany({ where: { discoveryBatchId: id } });
            await prisma.discoveryBatch.delete({ where: { id } });
            return lookup(criteria);
        });
        const cleanups = spyCleanups();

        await discoverWeeklyService.buildFinalPlaylist(id);

        expect(await fx.batch(id)).toBeNull();
        expect(await prisma.discoveryAlbum.count({ where: { userId: fx.userId } })).toBe(0);
        expect(endings()).toEqual([]);
        expect(cleanups.artists).not.toHaveBeenCalled();
        expect(cleanups.queue).not.toHaveBeenCalled();
    });

    it("completes the week when a cancel reaches it while the build's transaction holds it, and the cancel stands down", async () => {
        const id = `${P}cancel-waits`;
        await arrangeBatchWithOneAlbum(id);
        let cancel: Promise<boolean> | undefined;
        // the cancel starts at the build's first album write, after the transaction read the week and before it wrote
        buildWithFirstAlbumWrite(async () => {
            cancel = discoverWeeklyService.failBatch(id, CANCELLED);
            await untilLockWait(`UPDATE "public"."DiscoveryBatch"`);
        });

        await discoverWeeklyService.buildFinalPlaylist(id);

        expect(await cancel).toBe(false);
        const batch = await fx.batch(id);
        expect(batch?.status).toBe("completed");
        expect(batch?.errorMessage).toBeNull();
        expect(batch?.finalSongCount).toBe(1);
        expect(endings()).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "completed" } },
        ]);
    });

    it("fails the week, storing nothing, when its completed write does not land", async () => {
        const id = `${P}completed-missed`;
        await arrangeBatchWithOneAlbum(id);
        jest.spyOn(batchUpdate, "updateBatchStatus").mockResolvedValueOnce({ success: false, retries: 10, error: "lost" });

        await discoverWeeklyService.buildFinalPlaylist(id);

        const batch = await fx.batch(id);
        expect(batch?.status).toBe("failed");
        expect(batch?.errorMessage).toContain("Playlist build failed");
        expect(await prisma.discoveryAlbum.count({ where: { userId: fx.userId } })).toBe(0);
        expect(endings()).toEqual([
            { type: "discover:complete", userId: fx.userId, payload: { batchId: id, status: "failed" } },
        ]);
    });
});
