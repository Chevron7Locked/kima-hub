/**
 * A waiting job never takes a download Kima removed (ticket 133). Lidarr 3.1.6 answers its queue from a list rebuilt
 * about once a minute, so the queue may still list a download Kima removed seconds ago; and a stored Grab event may be
 * replayed after Kima removed its download. Real database; Lidarr answers as recorded, its queue listing the download.
 */
import { prisma } from "../../utils/db";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { lidarrService } from "../lidarr";
import * as downloadJobs from "../downloads/jobs";
import { logger } from "../../utils/logger";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { GRAB_LISTED_WITHIN_MS } from "../lidarrRemovals";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const { replay } = useLidarrCancelScenario();

const USER = "zz-queue-take-user";
// The download and album the recorded Lidarr run queued, and the exchange after which its queue and album list answer.
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;
const QUEUE_LISTS_DOWNLOAD = 2777;
const ALBUM_MBID = "d0484284-1ee7-4157-951a-50f003cbcfb4";

/** A job Lidarr queued a download for that no webhook gave it. */
async function waitingJob() {
    return prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Album", type: "album", status: "processing",
            targetMbid: ALBUM_MBID, lidarrAlbumId: LIDARR_ALBUM, metadata: {},
        },
    });
}

/** Kima's removal of the download, made this many ms ago. */
async function removedAgo(ms: number) {
    await prisma.handledDownload.create({
        data: { downloadId: LIDARR_DOWNLOAD, reason: "Cancelled", createdAt: new Date(Date.now() - ms) },
    });
}

async function checkQueue() {
    replay().at(QUEUE_LISTS_DOWNLOAD);
    await simpleDownloadManager.checkWaitingJobs(await lidarrService.getReconciliationSnapshot());
}

const refOf = async (id: string) => (await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).lidarrRef;
const claimed = async () => (await prisma.handledDownload.count({ where: { downloadId: LIDARR_DOWNLOAD } })) === 1;

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("takes a queue entry nobody removed", async () => {
    const job = await waitingJob();

    await checkQueue();

    expect(await refOf(job.id)).toBe(LIDARR_DOWNLOAD);
});

it("leaves a job waiting when the queue lists a download Kima removed 10 seconds ago", async () => {
    const job = await waitingJob();
    await removedAgo(10_000);

    await checkQueue();

    expect(await refOf(job.id)).toBeNull();
    expect(await claimed()).toBe(true);
});

it("takes the same entry once its removal is over a minute old, and clears that removal", async () => {
    const job = await waitingJob();
    await removedAgo(GRAB_LISTED_WITHIN_MS + 5_000);

    await checkQueue();

    expect(await refOf(job.id)).toBe(LIDARR_DOWNLOAD);
    expect(await claimed()).toBe(false);
});

it("ties no job to a replayed grab whose download Kima removed after it heard of the grab", async () => {
    const job = await waitingJob();
    const heardAt = new Date(Date.now() - 5_000);
    await removedAgo(2_000);

    const answer = await simpleDownloadManager.onDownloadGrabbed(LIDARR_DOWNLOAD, ALBUM_MBID, "", "", LIDARR_ALBUM, { heardAt });

    expect(answer.matched).toBe(false);
    expect(await refOf(job.id)).toBeNull();
    expect(await claimed()).toBe(true);
});

it("ties a job to a grab heard after Kima's removal of an earlier one, and clears that removal", async () => {
    const job = await prisma.downloadJob.create({
        data: { userId: USER, subject: "Album", type: "album", status: "pending", targetMbid: ALBUM_MBID, metadata: {} },
    });
    await removedAgo(10_000);

    const answer = await simpleDownloadManager.onDownloadGrabbed(LIDARR_DOWNLOAD, ALBUM_MBID, "", "", LIDARR_ALBUM, {
        heardAt: new Date(),
    });

    expect(answer).toEqual({ matched: true, jobId: job.id });
    expect(await refOf(job.id)).toBe(LIDARR_DOWNLOAD);
    expect(await claimed()).toBe(false);
});
