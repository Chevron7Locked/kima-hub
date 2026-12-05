/**
 * While Lidarr's settings cannot be read, each Lidarr read answers as when Lidarr does not respond, never as when it is
 * off: an album download is held for Lidarr, the waiting-jobs check fails no job, Discover's artist reads throw, a
 * failed release is not taken as having no grab, and an artist delete names the settings read. With Lidarr cleanly
 * off, each answers as before. Real database; Lidarr answers as it did in a recorded run.
 */
import { prisma } from "../../utils/db";
import * as systemSettings from "../../utils/systemSettings";
import { IntegrationError, LidarrSettingsUnreadable } from "../../utils/errors";
import { lidarrService } from "../lidarr";
import { musicBrainzService } from "../musicbrainz";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { previewDiscoverArtists, removeDiscoverArtists } from "../discovery/discoverArtistCleanup";
import * as downloadJobs from "../downloads/jobs";
import { logger } from "../../utils/logger";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import type { ReconciliationSnapshot } from "../lidarr";

jest.setTimeout(30_000);

const { replay } = useLidarrCancelScenario();

const USER = "zz-lidarr-reads-unreadable";
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;
const RG = "d0484284-1ee7-4157-951a-50f003cbcfb4";
const ARTIST_MBID = "8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11";

const emptySnapshot = (): ReconciliationSnapshot => ({
    queue: new Map(), queueItems: [], completeAlbumIds: new Set(), completeAlbumMbids: new Set(), fetchedAt: new Date(),
});
const turn = () => ({ signal: new AbortController().signal, release: async () => undefined });
const row = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });

/** The settings reads throw, as a database outage just after a Lidarr settings save would: the next, or all. */
function settingsReadFails(every = false): void {
    lidarrService.reinitialize();
    const read = jest.spyOn(systemSettings, "getSystemSettings");
    const fault = new Error("Can't reach database server");
    if (every) read.mockRejectedValue(fault);
    else read.mockRejectedValueOnce(fault);
}

/** Runs `work` with the clock faked, stepping it until `work` settles, so Kima's retry waits pass at once. */
async function withFastRetries<T>(work: () => Promise<T>): Promise<T> {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "clearImmediate", "queueMicrotask"] });
    try {
        let settled = false;
        const running = work().finally(() => (settled = true));
        while (!settled) await jest.advanceTimersByTimeAsync(5_000);
        return await running;
    } finally {
        jest.useRealTimers();
    }
}

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue({ kind: "absent" } as any);
});

afterEach(async () => {
    jest.restoreAllMocks();
    await downloadJobs.whenIdle();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

const pendingAlbum = (id: string) =>
    prisma.downloadJob.create({
        data: {
            id,
            userId: USER,
            subject: "Brad Sucks - Guess Who’s a Mess",
            type: "album",
            status: "pending",
            targetMbid: RG,
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" },
        },
    });
const startAlbum = (id: string) => simpleDownloadManager.startDownload(id, "Brad Sucks", "Guess Who’s a Mess", RG);

/** A job whose Lidarr search ended longer ago than the grab wait, with no download yet. */
const pastGrabWait = () =>
    prisma.downloadJob.create({
        data: {
            userId: USER,
            subject: "Album",
            type: "album",
            status: "processing",
            lidarrAlbumId: LIDARR_ALBUM,
            metadata: { searchFinishedAt: new Date(Date.now() - 20 * 60_000).toISOString() },
        },
    });

describe("while Lidarr's settings cannot be read", () => {
    it("an album download is held for Lidarr, not failed as Lidarr not enabled", async () => {
        await pendingAlbum("lru_held");
        settingsReadFails(true);

        const result = await withFastRetries(() => startAlbum("lru_held"));

        expect(result).toMatchObject({ success: true, outcome: "held" });
        const job = await row("lru_held");
        expect(job).toMatchObject({ status: "pending", metadata: expect.objectContaining({ waitingForLidarr: true }) });
        expect(JSON.stringify(job)).not.toMatch(/not enabled/i);
        expect(replay().asked).toEqual([]);
    });

    it("the waiting-jobs check fails no job whose search Lidarr may still be running", async () => {
        const waiting = await pastGrabWait();
        settingsReadFails();

        await expect(simpleDownloadManager.checkWaitingJobs(emptySnapshot())).rejects.toBeInstanceOf(LidarrSettingsUnreadable);

        expect(await row(waiting.id)).toMatchObject({ status: "processing", error: null });
        expect(replay().asked).toEqual([]);
    });

    it.each([
        ["albumsBeingSearched", () => lidarrService.albumsBeingSearched()],
        ["readDiscoveryTaggedArtists", () => lidarrService.readDiscoveryTaggedArtists()],
        ["markDownloadFailed", () => lidarrService.markDownloadFailed(LIDARR_DOWNLOAD)],
    ])("%s throws, asking Lidarr nothing", async (_name, read) => {
        settingsReadFails();

        await expect(read()).rejects.toBeInstanceOf(LidarrSettingsUnreadable);
        expect(replay().asked).toEqual([]);
    });

    it("Discover's artist pass records the artists as unread, and its preview throws", async () => {
        settingsReadFails();
        const result = await removeDiscoverArtists(turn());
        expect(result.unread).toMatch(/Lidarr's settings could not be read/);

        settingsReadFails();
        await expect(previewDiscoverArtists()).rejects.toBeInstanceOf(LidarrSettingsUnreadable);
        expect(replay().asked).toEqual([]);
    });

    it("both artist deletes answer that the settings could not be read", async () => {
        settingsReadFails();
        expect(await lidarrService.deleteArtist(ARTIST_MBID)).toEqual({
            success: false,
            message: "Lidarr's settings could not be read",
        });

        settingsReadFails();
        expect(await lidarrService.deleteArtistById(12)).toEqual({
            success: false,
            message: "Lidarr's settings could not be read",
        });
        expect(replay().asked).toEqual([]);
    });
});

describe("with Lidarr cleanly off", () => {
    beforeEach(useNoLidarr);

    it("an album download fails as Lidarr not enabled", async () => {
        await pendingAlbum("lru_off");

        const result = await startAlbum("lru_off");

        expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Lidarr not enabled/) });
        expect((await row("lru_off")).status).toBe("failed");
        await expect(lidarrService.getAlbum(LIDARR_ALBUM)).rejects.toEqual(new IntegrationError("Lidarr not enabled", "lidarr"));
    });

    it("every read answers its off answer", async () => {
        expect(await lidarrService.albumsBeingSearched()).toEqual(new Set());
        expect(await lidarrService.readDiscoveryTaggedArtists()).toBeNull();
        expect(await lidarrService.markDownloadFailed(LIDARR_DOWNLOAD)).toBe(false);
        expect(await previewDiscoverArtists()).toBeNull();
        expect((await removeDiscoverArtists(turn())).unread).toBeUndefined();
        expect(await lidarrService.deleteArtist(ARTIST_MBID)).toEqual({ success: false, message: "Lidarr not enabled or configured" });
        expect(await lidarrService.deleteArtistById(12)).toEqual({ success: false, message: "Lidarr not enabled" });
        expect(replay().asked).toEqual([]);
    });

    it("the waiting-jobs check still fails a job past its grab wait", async () => {
        const waiting = await pastGrabWait();

        expect(await simpleDownloadManager.checkWaitingJobs(emptySnapshot())).toBe(1);

        expect((await row(waiting.id)).status).toBe("failed");
    });
});
