/**
 * Removing downloads the person no longer wants: a row Lidarr could not let go of stays open, owing its stop,
 * until the stuck-work check gets Lidarr to release it, and the health monitor does not start it again meanwhile;
 * every other row goes as before. Real database; Lidarr answers as it did in a recorded run, refusing when asked.
 */
import { prisma } from "../../utils/db";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { sourcePauseController } from "../sourcePauseController";
import { musicBrainzService } from "../musicbrainz";
import * as downloadJobs from "../downloads/jobs";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const { replay } = useLidarrCancelScenario();

const USER = "zz-remove-jobs-user";
// The download and album the recorded Lidarr run queued.
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;

const job = (status: string, extra: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: { userId: USER, subject: `Album ${status}`, type: "album", status, metadata: {}, ...extra },
    });

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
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

it("leaves a running download on the list, owing the stop, when Lidarr will not take it off the queue", async () => {
    const mine = await job("processing", { lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM });
    replay().refuse("DELETE", "/api/v1/queue/");

    const removed = await simpleDownloadManager.removeJobs([mine]);

    expect(removed).toBe(0);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row.status).toBe("processing");
    expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
});

it("leaves the row when Lidarr will only stop watching the queue entry", async () => {
    const mine = await job("processing", { lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM });
    replay().refuse("PUT", "/api/v1/album/monitor");

    const removed = await simpleDownloadManager.removeJobs([mine]);

    expect(removed).toBe(0);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row.status).toBe("processing");
    expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
});

it("removes a download Lidarr lets go of", async () => {
    const mine = await job("processing", { lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM });

    const removed = await simpleDownloadManager.removeJobs([mine]);

    expect(removed).toBe(1);
    expect(await prisma.downloadJob.count({ where: { id: mine.id } })).toBe(0);
});

it("removes a job with no Lidarr part while Lidarr refuses everything", async () => {
    const soulseek = await job("processing");
    replay().refuse("DELETE", "/api/v1/queue/");
    replay().refuse("PUT", "/api/v1/album/monitor");

    const removed = await simpleDownloadManager.removeJobs([soulseek]);

    expect(removed).toBe(1);
    expect(await prisma.downloadJob.count({ where: { id: soulseek.id } })).toBe(0);
});

it("does not resume a held job that owes a stop when Lidarr is back", async () => {
    const mine = await job("pending", {
        lidarrRef: LIDARR_DOWNLOAD,
        lidarrAlbumId: LIDARR_ALBUM,
        targetMbid: "mbid-held-owed",
        metadata: { waitingForLidarr: true, artistName: "Brad Sucks", albumTitle: "Nonesuch" },
    });
    replay().refuse("PUT", "/api/v1/album/monitor");
    await simpleDownloadManager.removeJobs([mine]);
    replay().allow();
    jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(false);
    jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue({ kind: "absent" } as any);
    const askedBefore = replay().asked.length;

    // The stuck-work check runs the owed stop; the health monitor's resume must not start it again first.
    expect(await simpleDownloadManager.resumeHeldDownloads()).toBe(0);

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row.status).toBe("pending");
    expect(row.metadata).toMatchObject({ waitingForLidarr: true, stopOwed: { reason: "Removed", remove: true } });
    expect(replay().asked.length).toBe(askedBefore);
});
