/**
 * A failed release searches its album again and records the search on the jobs still active; a job that settled
 * meanwhile (a cancel landing after the failed-release event) is left as it was, and an album with no active job
 * is not searched. Real test database; Lidarr's adapter and the failed-download report are stubbed.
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

const make = (id: string, status: string) =>
    prisma.downloadJob.create({
        data: {
            id, userId: USER, subject: "Brad Sucks - Naturally", type: "album", status, lidarrAlbumId: ALBUM_ID,
            metadata: { artistName: "Brad Sucks", albumTitle: "Naturally", lastError: "kept" },
        },
    });
const row = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });
const failedRelease = (ids: string[]) =>
    prisma.downloadJob.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } }).then((jobs) =>
        (simpleDownloadManager as any).onFailedRelease(jobs, "dl-failed-release", REASON) as Promise<void>
    );

let search: jest.SpyInstance;

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(simpleDownloadManager, "onImportFailed").mockResolvedValue({ searchAgain: true, retryingAlbumIds: [ALBUM_ID] });
    jest.spyOn(lidarrRemovals, "failImportedDownload").mockResolvedValue(true);
    search = jest.spyOn(lidarrService, "startAlbumSearch").mockResolvedValue(77);
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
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
