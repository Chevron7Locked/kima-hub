/**
 * A week the playlist build completes keeps each pick out of new weeks for the listener's `exclusionMonths`: the
 * exclusion expires that many months after the pick, and a setting of 0 writes none. An album that finishes
 * downloading after the build and is added by the reconcile is kept out the same way. Real database.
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
jest.mock("../../eventBus", () => ({
    eventBus: { emit: jest.fn() },
}));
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

const P = "zz-exclusion-";
const BATCH = `${P}batch`;
const fx = discoverBuildFixtures(P);
const MBID = "3372b3ce-c462-4937-9da3-011e93921b6b";
const names = { artistName: "Orelsan", albumTitle: "Civilisation" };

async function buildWith(exclusionMonths: number | null) {
    await fx.seedScanningBatch(BATCH, [{ ...names, albumMbid: MBID, lidarrAlbumId: 1, similarity: 0.7, tier: "medium" }]);
    if (exclusionMonths !== null) {
        await prisma.userDiscoverConfig.create({ data: { userId: fx.userId, exclusionMonths } });
    }
    await fx.seedDiscoverSong(BATCH, { ...names, rgMbid: MBID });
    await discoverWeeklyService.buildFinalPlaylist(BATCH);
    expect((await fx.batch(BATCH))?.status).toBe("completed");
}

const exclusions = () => prisma.discoverExclusion.findMany({ where: { userId: fx.userId } });

describe("buildFinalPlaylist keeps a pick out for the listener's exclusionMonths", () => {
    beforeAll(fx.wipe);
    afterAll(fx.wipe);
    beforeEach(fx.wipe);

    it("writes no exclusion under a setting of 0", async () => {
        await buildWith(0);

        expect(await exclusions()).toEqual([]);
    });

    it("expires the exclusion 3 months after the pick under a setting of 3", async () => {
        await buildWith(3);

        const [row] = await exclusions();
        const expected = new Date();
        expected.setMonth(expected.getMonth() + 3);
        expect(row.albumMbid).toBe(MBID);
        expect(Math.abs(row.expiresAt.getTime() - expected.getTime())).toBeLessThan(60_000);
    });

    it("uses 6 months for a listener with no saved settings", async () => {
        await buildWith(null);

        const [row] = await exclusions();
        const expected = new Date();
        expected.setMonth(expected.getMonth() + 6);
        expect(Math.abs(row.expiresAt.getTime() - expected.getTime())).toBeLessThan(60_000);
    });

    it("keeps out an album the reconcile adds after the build, for the same months", async () => {
        await fx.seedScanningBatch(BATCH, [{ ...names, albumMbid: MBID, lidarrAlbumId: 1, similarity: 0.7, tier: "medium" }]);
        await prisma.userDiscoverConfig.create({ data: { userId: fx.userId, exclusionMonths: 3 } });
        await prisma.discoveryBatch.update({ where: { id: BATCH }, data: { status: "completed", completedAt: new Date() } });
        await fx.seedDiscoverSong(BATCH, { ...names, rgMbid: MBID });

        await discoverWeeklyService.reconcileDiscoveryTracks();

        expect(await prisma.discoveryAlbum.count({ where: { userId: fx.userId, rgMbid: MBID } })).toBe(1);
        const [row] = await exclusions();
        const expected = new Date();
        expected.setMonth(expected.getMonth() + 3);
        expect(Math.abs(row.expiresAt.getTime() - expected.getTime())).toBeLessThan(60_000);
    });
});
