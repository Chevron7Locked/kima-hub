/**
 * The stale-job cleanup fails a Spotify import left in any active status past
 * two hours, including one that died while fetching the playlist, and leaves a
 * recent one alone. One import it can't fail is left for next time and the rest
 * are still failed. Real database.
 */
import { prisma } from "../../utils/db";
import { staleJobCleanupService } from "../staleJobCleanup";
import { eventBus, type SSEEvent } from "../eventBus";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import * as jobState from "../playlistImport/jobState";
import { logger } from "../../utils/logger";

jest.setTimeout(30_000);

const USER = "stale_cleanup_user";
const HOURS = 60 * 60 * 1000;
const ACTIVE = ["pending", "fetching", "downloading", "scanning", "creating_playlist"];

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

const job = (status: string, ageMs: number) =>
    prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
            status, albumsTotal: 1, tracksTotal: 1, pendingTracks: [], createdAt: new Date(Date.now() - ageMs),
        },
    });

it("fails an import stuck in any active status, and keeps a recent one", async () => {
    const stuck = await Promise.all(ACTIVE.map((status) => job(status, 3 * HOURS)));
    const recent = await job("fetching", 10 * 60 * 1000);

    const result = await staleJobCleanupService.cleanupAll();

    expect(result.spotifyImportJobs.ids.sort()).toEqual(stuck.map((j) => j.id).sort());
    const rows = await prisma.spotifyImportJob.findMany({ where: { userId: USER } });
    for (const row of rows) expect(row.status).toBe(row.id === recent.id ? "fetching" : "failed");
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
