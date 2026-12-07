/**
 * A failed release searches each album again and records the search on the jobs `onImportFailed` counted that are
 * still active; a job that settled meanwhile is left as it was. One album's fault does not starve the others, and
 * a replayed event counts nothing twice and searches only what was not searched. Real test database; Lidarr's
 * adapter and the failed-download report are stubbed.
 */

import { prisma } from "../../utils/db";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { lidarrService } from "../lidarr";
import * as lidarrRemovals from "../lidarrRemovals";
import * as downloadJobs from "../downloads/jobs";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const USER = "sdm_failed_release_user";
const ALBUM_ID = 31;
const REASON = "Lidarr found no tracks of the album in the download";

const make = (id: string, status: string, lidarrAlbumId = ALBUM_ID, extra: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            id, userId: USER, subject: "Brad Sucks - Naturally", type: "album", status, lidarrAlbumId, ...extra,
            metadata: { artistName: "Brad Sucks", albumTitle: "Naturally", lastError: "kept" },
        },
    });
const row = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });
const failedRelease = (ids: string[]) =>
    prisma.downloadJob.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } }).then((jobs) =>
        (simpleDownloadManager as any).onFailedRelease(jobs, "dl-failed-release", REASON) as Promise<void>
    );

let search: jest.SpyInstance;
let importFailed: jest.SpyInstance;

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    importFailed = jest.spyOn(simpleDownloadManager, "onImportFailed").mockImplementation(async (_id, _why, _mbid, only) => ({
        searchAgain: true,
        retryingJobs: (only ?? []).map((id) => ({ id, lidarrAlbumId: ALBUM_ID })),
    }));
    jest.spyOn(lidarrRemovals, "failImportedDownload").mockResolvedValue(true);
    search = jest.spyOn(lidarrService, "startAlbumSearch").mockResolvedValue(77);
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.userDiscoverConfig.deleteMany({ where: { userId: USER } });
    await prisma.lidarrReleaseOwed.deleteMany({ where: { lidarrAlbumId: ALBUM_ID } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("records the new search on every active job of the album", async () => {
    await make("sdm_fr_a", "processing");
    await make("sdm_fr_b", "pending");

    await failedRelease(["sdm_fr_a", "sdm_fr_b"]);

    expect(search).toHaveBeenCalledTimes(1);
    for (const id of ["sdm_fr_a", "sdm_fr_b"]) {
        expect((await row(id)).metadata).toMatchObject({ searchCommandId: 77, searchStartedAt: expect.any(String) });
    }
});

it("sends no search and writes nothing when the only job settled after the event", async () => {
    await make("sdm_fr_cancelled", "processing");
    jest.spyOn(lidarrRemovals, "failImportedDownload").mockImplementation(async () => {
        await prisma.downloadJob.update({ where: { id: "sdm_fr_cancelled" }, data: { status: "failed" } });
        return true;
    });

    await failedRelease(["sdm_fr_cancelled"]);

    expect(search).not.toHaveBeenCalled();
    expect((await row("sdm_fr_cancelled")).metadata).toEqual({ artistName: "Brad Sucks", albumTitle: "Naturally", lastError: "kept" });
});

it("searches once for the album and leaves a settled job beside an active one untouched", async () => {
    await make("sdm_fr_live", "processing");
    await make("sdm_fr_gone", "processing");
    jest.spyOn(lidarrRemovals, "failImportedDownload").mockImplementation(async () => {
        await prisma.downloadJob.update({ where: { id: "sdm_fr_gone" }, data: { status: "failed" } });
        return true;
    });

    await failedRelease(["sdm_fr_live", "sdm_fr_gone"]);

    expect(search).toHaveBeenCalledTimes(1);
    expect((await row("sdm_fr_live")).metadata).toMatchObject({ searchCommandId: 77 });
    expect((await row("sdm_fr_gone")).metadata).not.toHaveProperty("searchCommandId");
    expect((await row("sdm_fr_gone")).metadata).not.toHaveProperty("searchStartedAt");
});

it("writes nothing to a job that settles after the search was sent", async () => {
    await make("sdm_fr_late", "processing");
    search.mockImplementation(async () => {
        await prisma.downloadJob.update({ where: { id: "sdm_fr_late" }, data: { status: "failed" } });
        return 77;
    });

    await failedRelease(["sdm_fr_late"]);

    expect(search).toHaveBeenCalledTimes(1);
    expect((await row("sdm_fr_late")).metadata).not.toHaveProperty("searchCommandId");
});

it("searches the other albums when one album's search fails, and still ends failed", async () => {
    await make("sdm_fr_first", "processing", 31);
    await make("sdm_fr_second", "processing", 32);
    importFailed.mockResolvedValue({
        searchAgain: true,
        retryingJobs: [{ id: "sdm_fr_first", lidarrAlbumId: 31 }, { id: "sdm_fr_second", lidarrAlbumId: 32 }],
    });
    search.mockRejectedValueOnce(new Error("lidarr unreachable")).mockResolvedValueOnce(78);

    await expect(failedRelease(["sdm_fr_first", "sdm_fr_second"])).rejects.toThrow("lidarr unreachable");

    expect(search.mock.calls).toEqual([[31], [32]]);
    expect((await row("sdm_fr_first")).metadata).not.toHaveProperty("searchCommandId");
    expect((await row("sdm_fr_second")).metadata).toMatchObject({ searchCommandId: 78 });
});

it("sends no search for a job Soulseek took after the count", async () => {
    await make("sdm_fr_soulseek", "processing");
    jest.spyOn(lidarrRemovals, "failImportedDownload").mockImplementation(async () => {
        await downloadJobs.fallBack([{ id: "sdm_fr_soulseek" }], { reason: "x" }, prisma);
        return true;
    });

    await failedRelease(["sdm_fr_soulseek"]);

    expect(search).not.toHaveBeenCalled();
    expect((await row("sdm_fr_soulseek")).metadata).toMatchObject({ currentSource: "soulseek" });
    expect((await row("sdm_fr_soulseek")).metadata).not.toHaveProperty("searchCommandId");
});

it("records the search on no job Soulseek took after the search was sent, and its grab is owed a release", async () => {
    await make("sdm_fr_taken", "processing", ALBUM_ID, { targetMbid: "mbid-taken" });
    search.mockImplementation(async () => {
        await downloadJobs.fallBack([{ id: "sdm_fr_taken" }], { reason: "x" }, prisma);
        return 77;
    });

    await failedRelease(["sdm_fr_taken"]);

    const m = (await row("sdm_fr_taken")).metadata as Record<string, unknown>;
    expect(m).toMatchObject({ currentSource: "soulseek" });
    for (const field of ["searchCommandId", "searchStartedAt", "searchedFor"]) expect(m).not.toHaveProperty(field);
    const grabbed = await simpleDownloadManager.onDownloadGrabbed("dl-after", "mbid-taken", "Naturally", "Brad Sucks", ALBUM_ID);
    expect(grabbed).toEqual({ matched: false });
    expect(await prisma.lidarrReleaseOwed.findMany({ where: { lidarrRef: "dl-after" } })).toEqual([
        expect.objectContaining({ lidarrAlbumId: ALBUM_ID, mbids: ["mbid-taken"] }),
    ]);
});

describe("a grab caused by a search sent for a job that settled meanwhile", () => {
    const owingStop = { stopOwed: { reason: "Removed", remove: true } };

    it.each([
        ["failed", {}],
        ["completed", {}],
        ["failed", owingStop],
    ])("is Lidarr's own: no job takes it, nothing is owed and the %s job (%p) is as it was", async (status, extra) => {
        await make("sdm_fr_late_grab", "processing", ALBUM_ID, { targetMbid: "mbid-late" });
        search.mockImplementation(async () => {
            await prisma.downloadJob.update({ where: { id: "sdm_fr_late_grab" }, data: { status } });
            if ("stopOwed" in extra) await downloadJobs.mergeMetadata("sdm_fr_late_grab", extra);
            return 77;
        });
        await failedRelease(["sdm_fr_late_grab"]);
        const before = await row("sdm_fr_late_grab");

        const grabbed = await simpleDownloadManager.onDownloadGrabbed("dl-late", "mbid-late", "Naturally", "Brad Sucks", ALBUM_ID);

        expect(grabbed).toEqual({ matched: false });
        expect(await row("sdm_fr_late_grab")).toEqual(before);
        expect(before).toMatchObject({ status, lidarrRef: null });
        expect(before.metadata).not.toHaveProperty("searchCommandId");
        expect(await prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: ALBUM_ID } })).toBe(0);
    });

    it("is also Lidarr's own when Soulseek took the job after the search and settled it before the grab", async () => {
        await make("sdm_fr_taken_done", "processing", ALBUM_ID, { targetMbid: "mbid-done" });
        search.mockImplementation(async () => {
            await downloadJobs.fallBack([{ id: "sdm_fr_taken_done" }], { reason: "x" }, prisma);
            await prisma.downloadJob.update({ where: { id: "sdm_fr_taken_done" }, data: { status: "completed" } });
            return 77;
        });
        await failedRelease(["sdm_fr_taken_done"]);

        const grabbed = await simpleDownloadManager.onDownloadGrabbed("dl-done", "mbid-done", "Naturally", "Brad Sucks", ALBUM_ID);

        expect(grabbed).toEqual({ matched: false });
        expect(await prisma.lidarrReleaseOwed.count({ where: { lidarrAlbumId: ALBUM_ID } })).toBe(0);
    });
});

describe("with the real count of failed releases", () => {
    const held = { lidarrRef: "dl-failed-release" };

    beforeEach(() => importFailed.mockRestore());

    it("records the search on a job of the same album the count reached beyond the event's own jobs", async () => {
        await make("sdm_fr_held", "processing", ALBUM_ID, held);
        await make("sdm_fr_waiting", "processing", ALBUM_ID);

        await failedRelease(["sdm_fr_held"]);

        expect(search).toHaveBeenCalledTimes(1);
        expect((await row("sdm_fr_waiting")).attempts).toBe(1);
        expect((await row("sdm_fr_waiting")).metadata).toMatchObject({ searchCommandId: 77 });
    });

    it("searches no album whose job was at its limit and went on to fail", async () => {
        await prisma.userDiscoverConfig.upsert({
            where: { userId: USER }, create: { userId: USER, maxRetryAttempts: 1 }, update: { maxRetryAttempts: 1 },
        });
        await make("sdm_fr_live", "processing", 31, held);
        await make("sdm_fr_spent", "processing", 32, { ...held, attempts: 1 });

        await failedRelease(["sdm_fr_live", "sdm_fr_spent"]);

        expect(search.mock.calls).toEqual([[31]]);
        expect((await row("sdm_fr_spent")).metadata).not.toHaveProperty("searchCommandId");
    });

    it("on a replay after one album's search failed, counts nothing again and searches only that album", async () => {
        await make("sdm_fr_first", "processing", 31, held);
        await make("sdm_fr_second", "processing", 32, held);
        search.mockRejectedValueOnce(new Error("lidarr unreachable")).mockResolvedValue(78);

        await expect(failedRelease(["sdm_fr_first", "sdm_fr_second"])).rejects.toThrow("lidarr unreachable");
        await failedRelease(["sdm_fr_first", "sdm_fr_second"]);

        expect(search.mock.calls).toEqual([[31], [32], [31]]);
        expect((await row("sdm_fr_first")).attempts).toBe(1);
        expect((await row("sdm_fr_second")).attempts).toBe(1);
        expect((await row("sdm_fr_first")).metadata).toMatchObject({ searchCommandId: 78 });
    });

    it("on a replay after the job was grabbed again, sends no search that would overwrite the running one", async () => {
        await make("sdm_fr_regrabbed", "processing", ALBUM_ID, held);
        search.mockRejectedValueOnce(new Error("lidarr unreachable"));
        await expect(failedRelease(["sdm_fr_regrabbed"])).rejects.toThrow("lidarr unreachable");
        await prisma.downloadJob.update({ where: { id: "sdm_fr_regrabbed" }, data: { lidarrRef: "dl-regrabbed" } });

        await failedRelease(["sdm_fr_regrabbed"]);

        expect(search).toHaveBeenCalledTimes(1);
        expect((await row("sdm_fr_regrabbed")).metadata).not.toHaveProperty("searchCommandId");
    });

    it("on a replay after the search finished and was cleared, does not search again", async () => {
        await make("sdm_fr_done", "processing", ALBUM_ID, held);
        await failedRelease(["sdm_fr_done"]);
        const { searchCommandId: _id, searchStartedAt: _at, ...rest } = (await row("sdm_fr_done")).metadata as Record<string, unknown>;
        await prisma.downloadJob.update({
            where: { id: "sdm_fr_done" }, data: { metadata: { ...rest, searchFinishedAt: new Date().toISOString() } },
        });

        await failedRelease(["sdm_fr_done"]);

        expect(search).toHaveBeenCalledTimes(1);
    });

    it("still searches when an earlier search finished after the count was made", async () => {
        await make("sdm_fr_older", "processing", ALBUM_ID, held);
        await prisma.downloadJob.update({
            where: { id: "sdm_fr_older" },
            data: { metadata: { searchFinishedAt: new Date(Date.now() + 60_000).toISOString() } },
        });

        await failedRelease(["sdm_fr_older"]);

        expect(search).toHaveBeenCalledTimes(1);
        expect((await row("sdm_fr_older")).metadata).toMatchObject({ searchCommandId: 77, searchedFor: "dl-failed-release" });
    });

    it("searches again for a new failed download after an earlier search was recorded", async () => {
        await make("sdm_fr_twice", "processing", ALBUM_ID, held);
        await failedRelease(["sdm_fr_twice"]);
        await prisma.downloadJob.update({ where: { id: "sdm_fr_twice" }, data: { lidarrRef: "dl-second" } });
        const jobs = await prisma.downloadJob.findMany({ where: { id: "sdm_fr_twice" } });

        await (simpleDownloadManager as any).onFailedRelease(jobs, "dl-second", REASON);

        expect(search).toHaveBeenCalledTimes(2);
    });
});
