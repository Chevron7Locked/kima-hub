/**
 * A Lidarr settings read that throws leaves "is Lidarr on?" unknown, never "off": a stop keeps every job that may hold
 * something at Lidarr owing the stop, for the stuck-work check to retry once the settings read; Lidarr is not told to
 * stop watching an album; a Discover album is not removed. With Lidarr cleanly off, each answers as before. Real
 * database; Lidarr answers as it did in a recorded run.
 */
import { prisma } from "../../utils/db";
import * as systemSettings from "../../utils/systemSettings";
import { lidarrService } from "../lidarr";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { removeDiscoveryAlbum } from "../discovery/lidarrRemoval";
import { queueCleaner } from "../../jobs/queueCleaner";
import * as downloadJobs from "../downloads/jobs";
import { logger } from "../../utils/logger";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const { replay, unmonitored, removedFromQueue } = useLidarrCancelScenario();

const USER = "zz-lidarr-settings-unreadable";
// The download and album the recorded Lidarr run queued.
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;
const RG = "5d2c8e1f-6a6c-4f1b-9d43-6a2b7f0c1e11";

const job = (extra: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: { userId: USER, subject: "Album", type: "album", status: "processing", metadata: {}, ...extra },
    });
const onLidarr = () => job({ lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM });

/** The next settings read throws, as a database outage just after a Lidarr settings save would. */
function settingsReadFails(): void {
    lidarrService.reinitialize();
    jest.spyOn(systemSettings, "getSystemSettings").mockRejectedValueOnce(new Error("Can't reach database server"));
}

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
    jest.restoreAllMocks();
    await downloadJobs.whenIdle();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe("a stop whose Lidarr settings read fails", () => {
    it("keeps a cancelled job on Lidarr active and owing the cancel, asks Lidarr nothing, and lets the rest go", async () => {
        const mine = await onLidarr();
        const albumOnly = await job({ lidarrAlbumId: LIDARR_ALBUM });
        const soulseek = await job();
        settingsReadFails();

        const { letGo, held } = await simpleDownloadManager.stopAtLidarr([mine, albumOnly, soulseek], {
            reason: "Cancelled by user",
            remove: false,
        });

        expect(held.map((j) => j.id).sort()).toEqual([mine.id, albumOnly.id].sort());
        expect(letGo.map((j) => j.id)).toEqual([soulseek.id]);
        for (const id of [mine.id, albumOnly.id]) {
            const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id } });
            expect(row.status).toBe("processing");
            expect(row.metadata).toMatchObject({ stopOwed: { reason: "Cancelled by user", remove: false } });
        }
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: soulseek.id } })).status).toBe("failed");
        expect(replay().asked).toEqual([]);
    });

    it("keeps a removed job on Lidarr on the list owing the remove, and removes the rest", async () => {
        const mine = await job({ lidarrRef: LIDARR_DOWNLOAD });
        const soulseek = await job();
        settingsReadFails();

        expect(await simpleDownloadManager.removeJobs([mine, soulseek])).toBe(1);

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
        expect(row.status).toBe("processing");
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
        expect(await prisma.downloadJob.count({ where: { id: soulseek.id } })).toBe(0);
        expect(replay().asked).toEqual([]);
    });

    it("is carried out by the next stuck-work check once the settings read", async () => {
        const mine = await onLidarr();
        settingsReadFails();
        await simpleDownloadManager.stopAtLidarr([mine], { reason: "Cancelled by user", remove: false });

        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(removedFromQueue().length).toBe(1);
        expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });
});

describe("with Lidarr cleanly off", () => {
    beforeEach(useNoLidarr);

    it("a stop lets every job go and asks Lidarr nothing", async () => {
        const mine = await onLidarr();

        const { letGo, held } = await simpleDownloadManager.stopAtLidarr([mine], { reason: "Cancelled by user", remove: false });

        expect(held).toEqual([]);
        expect(letGo.map((j) => j.id)).toEqual([mine.id]);
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } })).status).toBe("failed");
        expect(replay().asked).toEqual([]);
    });

    it("unmonitorAlbum answers let go", async () => {
        expect(await lidarrService.unmonitorAlbum(LIDARR_ALBUM)).toBe(true);
    });

    it("a Discover album is not removed, because Lidarr is off", async () => {
        expect(await removeDiscoveryAlbum(LIDARR_ALBUM, RG)).toEqual({ removed: false, reason: "Lidarr is turned off" });
    });
});

it("unmonitorAlbum answers not let go when the settings read fails, asking Lidarr nothing", async () => {
    settingsReadFails();

    expect(await lidarrService.unmonitorAlbum(LIDARR_ALBUM)).toBe(false);
    expect(replay().asked).toEqual([]);
});

it("a Discover album is not removed when the settings read fails, and the reason names the read", async () => {
    settingsReadFails();

    const outcome = await removeDiscoveryAlbum(LIDARR_ALBUM, RG);

    expect(outcome).toEqual({ removed: false, reason: expect.stringMatching(/^Lidarr's settings could not be read/) });
    expect(replay().asked).toEqual([]);
});

it("a settings save during a settings read is not lost: the read is redone with the saved settings", async () => {
    lidarrService.reinitialize();
    const beforeSave = await systemSettings.getSystemSettings();
    let finishRead: () => void = () => undefined;
    jest.spyOn(systemSettings, "getSystemSettings").mockImplementationOnce(
        () => new Promise((resolve) => (finishRead = () => resolve(beforeSave)))
    );

    const answer = lidarrService.isEnabled();
    await useNoLidarr();
    finishRead();

    expect(await answer).toBe(false);
    expect(await lidarrService.isEnabled()).toBe(false);
});
