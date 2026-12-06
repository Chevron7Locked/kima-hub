/**
 * Before acquisition starts a download for an import, it asks whether the import is still open (the caller's check of
 * its stored status), so a stop from another process holds the searches where the in-process abort cannot reach.
 * Real database; Soulseek, Lidarr and MusicBrainz are stubbed.
 */
jest.mock("../soulseek", () => ({
    soulseekService: {
        searchAndDownloadAlbum: jest.fn(), searchAndDownloadBatch: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true), isSetUp: jest.fn().mockResolvedValue(true),
    },
}));
jest.mock("../simpleDownloadManager", () => ({ simpleDownloadManager: { startDownload: jest.fn() } }));

import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { soulseekService } from "../soulseek";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { acquisitionService } from "../acquisitionService";

const USER = "acquisition_import_open_user";
const REQUEST = { artistName: "Brad Sucks", albumTitle: "Guess Who's a Mess", mbid: "d0484284-1ee7-4157-951a-50f003cbcfb4", requestedTracks: [{ title: "One" }] };
const closed = { userId: USER, spotifyImportJobId: "an-import", stillOpen: jest.fn().mockResolvedValue(false) };

const downloadJobs = () => prisma.downloadJob.count({ where: { userId: USER } });

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

beforeEach(() => {
    (soulseekService.searchAndDownloadAlbum as jest.Mock).mockReset();
    (soulseekService.searchAndDownloadBatch as jest.Mock).mockReset();
    (simpleDownloadManager.startDownload as jest.Mock).mockReset();
});

describe("an import that is no longer open", () => {
    it("has no album acquired", async () => {
        const result = await acquisitionService.acquireAlbum(REQUEST, closed);

        expect(result).toMatchObject({ success: false, error: "Import cancelled" });
        expect(await downloadJobs()).toBe(0);
        expect(soulseekService.searchAndDownloadAlbum).not.toHaveBeenCalled();
        expect(simpleDownloadManager.startDownload).not.toHaveBeenCalled();
    });

    it("starts no Soulseek or Lidarr download for an album already past the queue", async () => {
        const viaSoulseek = await (acquisitionService as any).acquireAlbumViaSoulseek(REQUEST, closed);
        const viaLidarr = await (acquisitionService as any).acquireAlbumViaLidarr(REQUEST, closed);

        expect(viaSoulseek).toMatchObject({ success: false, error: "Import cancelled" });
        expect(viaLidarr).toMatchObject({ success: false, error: "Import cancelled" });
        expect(await downloadJobs()).toBe(0);
    });

    it("has no tracks acquired", async () => {
        const results = await acquisitionService.acquireTracks([{ artistName: "Brad Sucks", trackTitle: "One", albumTitle: "x" }], closed);

        expect(results).toEqual([{ success: false, error: "Import cancelled", stopped: true }]);
        expect(soulseekService.searchAndDownloadBatch).not.toHaveBeenCalled();
    });
});

describe("a track batch that aborts", () => {
    const TRACK = { artistName: "Brad Sucks", trackTitle: "One", albumTitle: "x" };
    const abort = (message: string) => Object.assign(new Error(message), { name: "AbortError" });

    it("records a cancel when the import was stopped meanwhile", async () => {
        (soulseekService.searchAndDownloadBatch as jest.Mock).mockRejectedValue(abort("This operation was aborted"));
        const stillOpen = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);

        const results = await acquisitionService.acquireTracks([TRACK], { userId: USER, stillOpen });

        expect(results).toEqual([{ success: false, error: "Import cancelled", stopped: true }]);
    });

    it("fails as a timeout while the import is still running", async () => {
        (soulseekService.searchAndDownloadBatch as jest.Mock).mockRejectedValue(abort("slskd search timed out"));

        const results = await acquisitionService.acquireTracks([TRACK], { userId: USER, stillOpen: async () => true });

        expect(results).toEqual([{ success: false, error: "Soulseek took too long to answer" }]);
    });
});

describe("a track batch that answers for each track", () => {
    const track = (trackTitle: string) => ({ artistName: "X", trackTitle, albumTitle: "x" });
    const open = { userId: USER, stillOpen: async () => true };
    const batch = (outcomes: Array<{ downloaded: boolean; error?: string }>) => ({
        successful: outcomes.filter((o) => o.downloaded).length,
        failed: outcomes.filter((o) => !o.downloaded).length,
        files: [],
        errors: [],
        outcomes,
    });
    const answers = (value: unknown) => (soulseekService.searchAndDownloadBatch as jest.Mock).mockResolvedValue(value);

    it("fails only the track whose own outcome failed, not one whose name it starts", async () => {
        answers({
            ...batch([{ downloaded: true }, { downloaded: false, error: "No match found on Soulseek" }]),
            errors: ["X - Intro (Reprise): No match found on Soulseek"],
        });

        const results = await acquisitionService.acquireTracks([track("Intro"), track("Intro (Reprise)")], open);

        expect(results.map((r) => r.success)).toEqual([true, false]);
        expect(results[1].error).toBe("No match found on Soulseek");
    });

    it("fails a track whose search or download was rejected, though no error names it", async () => {
        answers({
            ...batch([{ downloaded: false, error: "Download rejected: boom" }, { downloaded: true }]),
            errors: ["Download rejected: boom"],
        });

        const results = await acquisitionService.acquireTracks([track("One"), track("Two")], open);

        expect(results.map((r) => r.success)).toEqual([false, true]);
    });

    it("answers every track not downloaded as cancelled when the import was stopped during the batch", async () => {
        answers(batch([
            { downloaded: true },
            { downloaded: false, error: "Search rejected: AbortError" },
            { downloaded: false, error: "Download rejected: AbortError" },
        ]));
        const stillOpen = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);

        const results = await acquisitionService.acquireTracks(
            [track("One"), track("Two"), track("Three")], { userId: USER, stillOpen });

        expect(results[0]).toMatchObject({ success: true });
        expect(results.slice(1)).toEqual([
            { success: false, error: "Import cancelled", stopped: true },
            { success: false, error: "Import cancelled", stopped: true },
        ]);
    });

    it("keeps a failure's own reason while the import is still open", async () => {
        answers(batch([{ downloaded: false, error: "Search rejected: slskd search timed out" }]));

        const results = await acquisitionService.acquireTracks([track("One")], open);

        expect(results).toEqual([expect.objectContaining({ success: false, error: "Search rejected: slskd search timed out" })]);
        expect(results[0].stopped).toBeUndefined();
    });
});
