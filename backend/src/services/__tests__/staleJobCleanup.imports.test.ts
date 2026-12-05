/**
 * The stale-job cleanup fails a Spotify import in any active status with no write for two hours, including one that
 * died while fetching the playlist, and leaves one still making progress alone however old it is. A pending import
 * the import queue still holds is left alone. One import it can't fail is left for next time and the rest are still
 * failed. Real database and Redis.
 */
import { prisma } from "../../utils/db";
import { staleJobCleanupService } from "../staleJobCleanup";
import { eventBus, type SSEEvent } from "../eventBus";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import * as jobState from "../playlistImport/jobState";
import { logger } from "../../utils/logger";
import { importQueue } from "../../workers/queues";
import { closeQueue } from "../../__tests__/helpers/closeQueue";

jest.setTimeout(30_000);

const USER = "stale_cleanup_user";
const HOURS = 60 * 60 * 1000;
const ACTIVE = ["pending", "fetching", "downloading", "scanning", "creating_playlist"];

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await closeQueue(importQueue);
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

/** An import begun `ageMs` ago whose last write was `idleMs` ago (default: its start). Prisma stamps `updatedAt`, so
 * it is set by SQL. */
const job = async (status: string, ageMs: number, idleMs = ageMs) => {
    const row = await prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
            status, albumsTotal: 1, tracksTotal: 1, pendingTracks: [], createdAt: new Date(Date.now() - ageMs),
        },
    });
    const updatedAt = new Date(Date.now() - idleMs);
    await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = ${updatedAt} WHERE id = ${row.id}`;
    return row;
};

it("fails an import stuck in any active status, and keeps a recent one", async () => {
    const stuck = await Promise.all(ACTIVE.map((status) => job(status, 3 * HOURS)));
    const recent = await job("fetching", 10 * 60 * 1000);

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.spotifyImportJobs.ids.sort()).toEqual(stuck.map((j) => j.id).sort());
    const rows = await prisma.spotifyImportJob.findMany({ where: { userId: USER } });
    for (const row of rows) expect(row.status).toBe(row.id === recent.id ? "fetching" : "failed");
});

it("keeps an old import that is still making progress, and fails one with no write for two hours", async () => {
    await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    const live = await job("downloading", 3 * HOURS, 10 * 60 * 1000);
    const idle = await job("downloading", 3 * HOURS);

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.spotifyImportJobs.ids).toEqual([idle.id]);
    const rows = await prisma.spotifyImportJob.findMany({ where: { id: { in: [live.id, idle.id] } } });
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
        [live.id]: "downloading",
        [idle.id]: "failed",
    });
});

it("keeps a pending import the import queue still holds, and fails one the queue lost", async () => {
    await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    const queued = await job("pending", 3 * HOURS);
    const lost = await job("pending", 3 * HOURS);
    await importQueue.add("import", { importJobId: queued.id, userId: USER, albumMbidsToDownload: [] },
        { jobId: queued.id, delay: 60 * 60_000 });
    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.spotifyImportJobs.ids).toEqual([lost.id]);
        const rows = await prisma.spotifyImportJob.findMany({ where: { id: { in: [queued.id, lost.id] } } });
        expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
            [queued.id]: "pending",
            [lost.id]: "failed",
        });
    } finally {
        await (await importQueue.getJob(queued.id))?.remove();
    }
});

it("tells the person's import page of each import it fails", async () => {
    const stuck = await job("downloading", 3 * HOURS);
    const heard: SSEEvent[] = [];
    const stop = eventBus.subscribe(USER, { send: (event) => (heard.push(event), true) });

    await staleJobCleanupService.cleanupAll();
    stop();

    expect(heard).toEqual(expect.arrayContaining([
        expect.objectContaining({
            type: "import:progress",
            payload: expect.objectContaining({ jobId: stuck.id, status: "failed", error: "Cleaned up as stale by user request" }),
        }),
    ]));
});

it("fails the other stale imports when failing one throws, and still answers with its counts", async () => {
    await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    const first = await job("downloading", 3 * HOURS);
    const second = await job("scanning", 3 * HOURS);
    const realFail = jobState.failImportJob;
    const spy = jest.spyOn(jobState, "failImportJob").mockImplementation((id, error) =>
        id === first.id ? Promise.reject(new Error("connection lost")) : realFail(id, error));
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.spotifyImportJobs).toEqual({ cleaned: 1, ids: [second.id] });
        expect(result).toEqual(expect.objectContaining({
            discoveryBatches: expect.objectContaining({ cleaned: expect.any(Number) }),
            downloadJobs: expect.objectContaining({ cleaned: expect.any(Number) }),
            bullQueues: expect.objectContaining({ cleaned: expect.any(Number) }),
        }));
        const rows = await prisma.spotifyImportJob.findMany({ where: { id: { in: [first.id, second.id] } } });
        expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
            [first.id]: "downloading",
            [second.id]: "failed",
        });
        expect(logged).toHaveBeenCalledWith(expect.stringContaining(first.id), expect.anything());
    } finally {
        spy.mockRestore();
        logged.mockRestore();
    }
});

it("still reports the download and batch halves when the import half's read throws", async () => {
    const stuckDownload = await prisma.downloadJob.create({
        data: {
            userId: USER, type: "album", status: "processing", subject: "Brad Sucks - Guess Who's a Mess",
            createdAt: new Date(Date.now() - 3 * HOURS),
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who's a Mess" },
        },
    });
    const stuckBatch = await prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date("2026-11-02T00:00:00.000Z"), targetSongCount: 1, totalAlbums: 1,
            status: "downloading", createdAt: new Date(Date.now() - 2 * HOURS),
        },
    });
    const stuckImport = await job("downloading", 3 * HOURS);
    const read = jest.spyOn(prisma.spotifyImportJob, "findMany").mockRejectedValueOnce(new Error("database gone"));
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    try {
        const result = await staleJobCleanupService.cleanupAll();

        expect(result.spotifyImportJobs).toEqual({ cleaned: 0, ids: [] });
        expect(result.downloadJobs.ids).toContain(stuckDownload.id);
        expect(result.discoveryBatches.ids).toContain(stuckBatch.id);
        expect(result.totalCleaned).toBe(result.discoveryBatches.cleaned + result.downloadJobs.cleaned
            + result.bullQueues.cleaned);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("Spotify imports"), expect.anything());
        expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: stuckImport.id } })).status)
            .toBe("downloading");
    } finally {
        read.mockRestore();
        logged.mockRestore();
        await prisma.downloadJob.deleteMany({ where: { id: stuckDownload.id } });
        await prisma.discoveryBatch.deleteMany({ where: { id: stuckBatch.id } });
        await prisma.spotifyImportJob.deleteMany({ where: { id: stuckImport.id } });
    }
});
