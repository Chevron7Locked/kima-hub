/**
 * A stop landing before Lidarr's queue lists a download it just grabbed (ticket 124): Lidarr lists a grab only on its
 * next queue refresh, so for about a minute a download missing from the queue may still be running. The stop is then
 * owed, not counted as let go. Also a grab reusing the id of a download Kima removed before (a torrent's hash), which
 * an earlier removal's claim must not hold. Real database; Lidarr answers as recorded, its queue listing nothing.
 */
import { prisma } from "../../utils/db";
import { simpleDownloadManager } from "../simpleDownloadManager";
import * as downloadJobs from "../downloads/jobs";
import { logger } from "../../utils/logger";
import { queueCleaner } from "../../jobs/queueCleaner";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { emptyQueueReply } from "../../__tests__/helpers/lidarrReplay";
import { GRAB_LISTED_WITHIN_MS } from "../lidarrRemovals";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { dispatchWebhookEvent, processStoredEvent } from "../webhookHandlers";
import { webhookEventStore } from "../webhookEventStore";

jest.setTimeout(30_000);

const { replay, unmonitored, removedFromQueue } = useLidarrCancelScenario();

const USER = "zz-fresh-grab-user";
// The download and album the recorded Lidarr run queued.
const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
const LIDARR_ALBUM = 308;
const QUEUE_DELETE = "/api/v1/queue/1154813163?removeFromClient=true&blocklist=false&skipRedownload=true";
const ALBUM_MBID = "d0484284-1ee7-4157-951a-50f003cbcfb4";
const SECOND_ALBUM_MBID = "zz-fresh-grab-second-album";
const WEBHOOK_SOURCE = "zz-fresh-grab-webhook";

let stopListingNothing: () => void;

/** A pending job Lidarr's grab webhook gave the download to just now. */
async function freshlyGrabbed(): Promise<downloadJobs.StoppableJob> {
    const job = await prisma.downloadJob.create({
        data: { userId: USER, subject: "Album", type: "album", status: "pending", targetMbid: ALBUM_MBID, metadata: {} },
    });
    await downloadJobs.grab([job], { downloadId: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM, albumMbid: ALBUM_MBID, bundle: false });
    return prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
}

/** Moves the job's grab back past the time Lidarr's queue takes to list one. */
async function grabbedLongAgo(id: string): Promise<downloadJobs.StoppableJob> {
    const job = await prisma.downloadJob.findUniqueOrThrow({ where: { id } });
    const grabbedAt = new Date(Date.now() - GRAB_LISTED_WITHIN_MS - 5_000).toISOString();
    return prisma.downloadJob.update({ where: { id }, data: { metadata: { ...(job.metadata as object), grabbedAt } } });
}

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    stopListingNothing = replay().answerFrom(emptyQueueReply());
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    await prisma.webhookEvent.deleteMany({ where: { source: WEBHOOK_SOURCE } });
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("owes a cancel of a download grabbed seconds ago that Lidarr's queue does not list yet", async () => {
    const mine = await freshlyGrabbed();

    const { letGo, held } = await simpleDownloadManager.stopAtLidarr([mine], { reason: "Cancelled by user", remove: false });

    expect(letGo).toEqual([]);
    expect(held.map((j) => j.id)).toEqual([mine.id]);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row.status).toBe("processing");
    expect(row.metadata).toMatchObject({ stopOwed: { reason: "Cancelled by user", remove: false } });
    expect(removedFromQueue()).toEqual([]);
    expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
});

it("removes it from the queue and settles the job on the stuck-work rerun once Lidarr lists it", async () => {
    const mine = await freshlyGrabbed();
    await simpleDownloadManager.stopAtLidarr([mine], { reason: "Cancelled by user", remove: false });

    stopListingNothing();
    await queueCleaner.recoverStuckWork();

    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
    expect(row.metadata).not.toHaveProperty("stopOwed");
});

it("keeps a person's remove of a download grabbed seconds ago on the list, owing the remove", async () => {
    const mine = await freshlyGrabbed();

    expect(await simpleDownloadManager.removeJobs([mine])).toBe(0);

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row.status).toBe("processing");
    expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
});

it("cancels a download the queue does not list once its grab is over a minute old", async () => {
    const mine = await grabbedLongAgo((await freshlyGrabbed()).id);

    const { letGo } = await simpleDownloadManager.stopAtLidarr([mine], { reason: "Cancelled by user", remove: false });

    expect(letGo.map((j) => j.id)).toEqual([mine.id]);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
    expect(row.metadata).not.toHaveProperty("stopOwed");
});

it("counts the owed stop let go on a rerun once the minute has passed with the queue still not listing it", async () => {
    const mine = await freshlyGrabbed();
    await simpleDownloadManager.stopAtLidarr([mine], { reason: "Cancelled by user", remove: false });
    await grabbedLongAgo(mine.id);

    await queueCleaner.recoverStuckWork();

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
    expect(row.metadata).not.toHaveProperty("stopOwed");
});

it("holds a job that Lidarr's grab gave the download to while the stop was asking Lidarr", async () => {
    const waiting = await prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Album", type: "album", status: "pending",
            targetMbid: ALBUM_MBID, lidarrAlbumId: LIDARR_ALBUM, metadata: {},
        },
    });
    let grabbed = false;
    replay().whileAsked("PUT", "/api/v1/album/monitor", async () => {
        if (grabbed) return;
        grabbed = true;
        const grab = { downloadId: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM, albumMbid: ALBUM_MBID, bundle: false };
        expect(await downloadJobs.grab([waiting], grab)).toHaveLength(1);
    });

    const { held } = await simpleDownloadManager.stopAtLidarr([waiting], { reason: "Cancelled by user", remove: false });

    expect(held.map((j) => j.id)).toEqual([waiting.id]);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } });
    expect(row).toMatchObject({ status: "failed", lidarrRef: LIDARR_DOWNLOAD });
    expect(row.metadata).toMatchObject({ stopOwed: { reason: "Cancelled by user", remove: false } });
});

it("answers a playlist import's cancel of a download grabbed seconds ago as held", async () => {
    const mine = await freshlyGrabbed();
    // As the import reads its downloads: without their metadata.
    const unfinished = await prisma.downloadJob.findMany({
        where: { id: mine.id },
        select: { id: true, status: true, lidarrRef: true, lidarrAlbumId: true, targetMbid: true },
    });

    expect(await simpleDownloadManager.cancelJobs(unfinished)).toEqual([mine.id]);
    expect(removedFromQueue()).toEqual([]);
});

it("holds a download grabbed seconds ago that another caller has claimed and the queue does not list", async () => {
    const mine = await freshlyGrabbed();
    await prisma.handledDownload.create({ data: { downloadId: LIDARR_DOWNLOAD, reason: "Cancelled" } });

    expect(await simpleDownloadManager.cancelJobs([mine])).toEqual([mine.id]);
});

it("stops a download Lidarr grabbed again under the id of one Kima removed before", async () => {
    // The earlier cancel's removal of the same release: a torrent's download id is its hash.
    await prisma.handledDownload.create({ data: { downloadId: LIDARR_DOWNLOAD, reason: "Cancelled" } });
    const waiting = await prisma.downloadJob.create({
        data: { userId: USER, subject: "Album", type: "album", status: "pending", targetMbid: ALBUM_MBID, metadata: {} },
    });
    await simpleDownloadManager.onDownloadGrabbed(LIDARR_DOWNLOAD, ALBUM_MBID, "", "", LIDARR_ALBUM);
    stopListingNothing();

    const regrabbed = await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } });
    const { letGo } = await simpleDownloadManager.stopAtLidarr([regrabbed], { reason: "Cancelled by user", remove: false });

    expect(letGo.map((j) => j.id)).toEqual([waiting.id]);
    expect(removedFromQueue()).toEqual([QUEUE_DELETE]);
});

it("keeps a removal made while a bundle's grab gives the download to its albums one by one", async () => {
    await prisma.downloadJob.createMany({
        data: [ALBUM_MBID, SECOND_ALBUM_MBID].map((targetMbid) => ({
            userId: USER, subject: "Album", type: "album", status: "pending", targetMbid, metadata: {},
        })),
    });
    const grabbed = simpleDownloadManager.onDownloadGrabbed.bind(simpleDownloadManager);
    jest.spyOn(simpleDownloadManager, "onDownloadGrabbed").mockImplementationOnce(async (...args) => {
        const answer = await grabbed(...args);
        // A cancel of the first album's job, removing the download before the second album's turn.
        await prisma.handledDownload.create({ data: { downloadId: LIDARR_DOWNLOAD, reason: "Cancelled" } });
        return answer;
    });

    await dispatchWebhookEvent("Grab", {
        downloadId: LIDARR_DOWNLOAD,
        albums: [{ mbId: ALBUM_MBID, id: LIDARR_ALBUM }, { mbId: SECOND_ALBUM_MBID, id: LIDARR_ALBUM + 1 }],
    });

    const second = await prisma.downloadJob.findFirstOrThrow({ where: { userId: USER, targetMbid: SECOND_ALBUM_MBID } });
    expect(second.lidarrRef).toBeNull();
    expect((await simpleDownloadManager.onImportFailed(LIDARR_DOWNLOAD, "Removed")).jobId).toBeUndefined();
});

it("ties no job to a download removed after Lidarr's grab event arrived, when that event is processed later", async () => {
    const waiting = await prisma.downloadJob.create({
        data: { userId: USER, subject: "Album", type: "album", status: "pending", targetMbid: ALBUM_MBID, metadata: {} },
    });
    const payload = { eventType: "Grab", downloadId: LIDARR_DOWNLOAD, albums: [{ mbId: ALBUM_MBID, id: LIDARR_ALBUM }] };
    const { event } = await webhookEventStore.storeEvent(WEBHOOK_SOURCE, "Grab", payload);
    // Kima removes the download before the stored event is processed, as when the event is replayed on a restart.
    await prisma.handledDownload.create({ data: { downloadId: LIDARR_DOWNLOAD, reason: "Cancelled" } });

    await processStoredEvent(event);

    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: waiting.id } })).lidarrRef).toBeNull();
    expect((await simpleDownloadManager.onImportFailed(LIDARR_DOWNLOAD, "Removed")).jobId).toBeUndefined();
});
