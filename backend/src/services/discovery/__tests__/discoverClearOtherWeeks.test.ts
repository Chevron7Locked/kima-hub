/**
 * A clear of a Discover album already in the library forgets the finished download rows of ended weeks, and of the
 * clearing listener's own week, but not those of another listener's week still running: that week counts them. The
 * orphan sweep (no listener) forgets every row. Real database; the scan request is stubbed.
 */
jest.mock("../../../workers/scanRequest", () => ({ requestScan: jest.fn().mockResolvedValue(undefined) }));

import { prisma } from "../../../utils/db";
import { clearDiscoverAlbum } from "../discoverClearing";
import { discoverWeeklyService } from "../../discoverWeekly";
import * as downloadJobs from "../../downloads/jobs";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";

const MARK = "zz-clear-other-weeks";
const A = `${MARK}-a`;
const B = `${MARK}-b`;
const RG = "6a1f0c52-3b7e-4d49-8c0a-5e2d9f1b7a34";
const target = { rgMbid: RG, artistName: "Low", albumTitle: "Double Negative", artistMbid: null, lidarrAlbumId: null, suggestionIds: [] };

async function cleanup() {
    await prisma.downloadJob.deleteMany({ where: { userId: { in: [A, B] } } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: { in: [A, B] } } });
    await prisma.unavailableAlbum.deleteMany({ where: { userId: { in: [A, B] } } });
    await prisma.track.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.album.deleteMany({ where: { identityKey: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { identityKey: { startsWith: MARK } } });
    await prisma.user.deleteMany({ where: { id: { in: [A, B] } } });
}

/** The album A liked into the library, with both listeners present. */
async function libraryAlbum() {
    for (const id of [A, B]) await prisma.user.create({ data: { id, username: id, passwordHash: "x", role: "user" } });
    const artist = await prisma.artist.create({ data: { name: "Low", identityKey: `${MARK}-artist` } });
    await prisma.album.create({
        data: { rgMbid: RG, identityKey: `${MARK}-album`, primaryType: "Album", title: "Double Negative", artistId: artist.id, location: "LIBRARY" },
    });
}

/** A listener's week of the given status holding a finished job of the album. */
async function weekWithJob(userId: string, status: string, weekStart: string) {
    const batch = await prisma.discoveryBatch.create({ data: { userId, weekStart: new Date(weekStart), targetSongCount: 10, status } });
    const job = await prisma.downloadJob.create({
        data: {
            userId, subject: "Low - Double Negative", type: "album", status: "completed", targetMbid: RG, discoveryBatchId: batch.id,
            metadata: { currentSource: "soulseek", artistName: "Low", albumTitle: "Double Negative" },
        },
    });
    return { batch, job };
}

// A row in a week is deleted in the week's lane after the clear returns.
async function rowExists(id: string) {
    await downloadJobs.whenIdle();
    return (await prisma.downloadJob.findUnique({ where: { id } })) !== null;
}

beforeEach(cleanup);
afterAll(async () => {
    await cleanup();
    await closeEngineConnections();
});

describe("clearing a Discover album already in the library", () => {
    it("leaves another listener's running week its finished job of the album, so the week completes with its count", async () => {
        await libraryAlbum();
        const { batch, job } = await weekWithJob(B, "downloading", "2026-12-07");

        await clearDiscoverAlbum({ ...target, weekOf: A });

        expect(await rowExists(job.id)).toBe(true);
        await discoverWeeklyService.checkBatchCompletion(batch.id);
        const week = await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } });
        expect(week).toMatchObject({ status: "scanning", completedAlbums: 1, failedAlbums: 0 });
    });

    it("forgets another listener's ended week's finished job of the album", async () => {
        await libraryAlbum();
        const { job } = await weekWithJob(B, "completed", "2026-11-30");

        await clearDiscoverAlbum({ ...target, weekOf: A });

        expect(await rowExists(job.id)).toBe(false);
    });

    it("forgets the clearing listener's own running week's finished job of the album", async () => {
        await libraryAlbum();
        const { job } = await weekWithJob(A, "downloading", "2026-12-07");

        await clearDiscoverAlbum({ ...target, weekOf: A });

        expect(await rowExists(job.id)).toBe(false);
    });

    it("forgets a running week's finished job when no listener is clearing (the orphan sweep)", async () => {
        await libraryAlbum();
        const { job } = await weekWithJob(B, "downloading", "2026-12-07");

        await clearDiscoverAlbum(target);

        expect(await rowExists(job.id)).toBe(false);
    });
});
