/**
 * A week the playlist build completes records when the listener's Discover was last made, which the page shows as
 * "updated <date>"; a week that fails records nothing. Real database.
 */
import { discoverWeeklyService } from "../../discoverWeekly";
import { prisma } from "../../../utils/db";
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

const P = "zz-generatedAt-";
const BATCH = `${P}batch`;
const fx = discoverBuildFixtures(P);
const MBID = "3372b3ce-c462-4937-9da3-011e93921b6b";
const names = { artistName: "Orelsan", albumTitle: "Civilisation" };

const config = () => prisma.userDiscoverConfig.findUnique({ where: { userId: fx.userId } });

describe("buildFinalPlaylist records when Discover was last made", () => {
    beforeAll(fx.wipe);
    afterAll(fx.wipe);
    beforeEach(fx.wipe);

    it("stamps the week's completion time, keeping the listener's settings", async () => {
        await fx.seedScanningBatch(BATCH, [{ ...names, albumMbid: MBID, lidarrAlbumId: 1, similarity: 0.7, tier: "medium" }]);
        await prisma.userDiscoverConfig.create({ data: { userId: fx.userId, playlistSize: 25 } });
        await fx.seedDiscoverSong(BATCH, { ...names, rgMbid: MBID });

        await discoverWeeklyService.buildFinalPlaylist(BATCH);

        const week = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: BATCH } });
        expect(week.status).toBe("completed");
        expect((await config())?.lastGeneratedAt).toEqual(week.completedAt);
        expect((await config())?.playlistSize).toBe(25);
    });

    it("stamps it for a listener with no saved settings", async () => {
        await fx.seedScanningBatch(BATCH, [{ ...names, albumMbid: MBID, lidarrAlbumId: 1, similarity: 0.7, tier: "medium" }]);
        await fx.seedDiscoverSong(BATCH, { ...names, rgMbid: MBID });

        await discoverWeeklyService.buildFinalPlaylist(BATCH);

        expect((await config())?.lastGeneratedAt).toBeInstanceOf(Date);
    });

    it("records nothing for a week that ends with no songs", async () => {
        await fx.seedScanningBatch(BATCH, [{ ...names, albumMbid: MBID, lidarrAlbumId: 1, similarity: 0.7, tier: "medium" }]);

        await discoverWeeklyService.buildFinalPlaylist(BATCH);

        expect((await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: BATCH } })).status).toBe("failed");
        expect((await config())?.lastGeneratedAt ?? null).toBeNull();
    });
});
