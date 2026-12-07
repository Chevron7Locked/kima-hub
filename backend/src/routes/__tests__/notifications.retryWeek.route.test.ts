/**
 * POST /notifications/downloads/:id/retry on a Discover album works the replacement under its week's own stop: the
 * week ending (a cancel, a timeout, a failure) answers an album waiting for a queue slot at once, and one in its
 * Soulseek search is aborted. A library album has no week to watch. Soulseek's carry-on of a week's album is
 * stopped the same way. Real database, router, discover module and
 * acquisition; Soulseek, MusicBrainz and Lidarr's start are stubbed.
 */
import { randomUUID } from "crypto";
import express from "express";
import request from "supertest";
import notificationRoutes from "../notifications";
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import * as downloadJobs from "../../services/downloads/jobs";
import { connectJobOwners } from "../../services/downloads/owners";
import { acquisitionService } from "../../services/acquisitionService";
import { discoverWeeklyService, WEEK_END_POLL_MS } from "../../services/discoverWeekly";
import { soulseekService } from "../../services/soulseek";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { musicBrainzService } from "../../services/musicbrainz";
import { answered } from "../../utils/outcome";
import * as discoverArtistCleanup from "../../services/discovery/discoverArtistCleanup";
import { mountAsServer } from "./helpers/serverMount";

jest.mock("../../middleware/auth", () => ({
    requireAcquirePermission: require("../../__tests__/helpers/acquireGateOff").acquireGateOff,
    requireAuth: (req: any, _res: any, next: any) => {
        req.user = { id: "nrw_user", role: "user" };
        next();
    },
}));
jest.setTimeout(60_000);

const USER = "nrw_user";
const MBID = "e1e10000-1111-2222-3333-444455556666";
const app = mountAsServer(express().use(express.json()), "/notifications", notificationRoutes, "/api/notifications");
const retry = (id: string) => request(app).post(`/notifications/downloads/${id}/retry`);

const queue = () => (acquisitionService as any).albumQueue;
let releaseHeld: () => void;
let held: Promise<void>;
let search: jest.SpyInstance;
let acquire: jest.SpyInstance;
let concurrency: number;

beforeAll(async () => {
    connectJobOwners();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "admin", tokenVersion: 0 } });
});

beforeEach(() => {
    held = new Promise<void>((resolve) => { releaseHeld = resolve; });
    concurrency = queue().concurrency;
    jest.spyOn(acquisitionService as never, "updateQueueConcurrency").mockResolvedValue(undefined as never);
    jest.spyOn(acquisitionService as never, "sourcesSetUp").mockResolvedValue({ settings: {}, soulseek: true, lidarr: true } as never);
    jest.spyOn(acquisitionService as never, "getDownloadBehavior").mockResolvedValue(
        { primarySource: "soulseek", hasFallbackSource: true, fallbackSource: "lidarr" } as never);
    jest.spyOn(acquisitionService as never, "canonicalArtistName").mockImplementation((async (r: { artistName: string }) => r.artistName) as never);
    jest.spyOn(musicBrainzService, "getAlbumCatalogue").mockResolvedValue(
        answered({ recordings: [{ title: "One", position: 1 }, { title: "Two", position: 2 }] }) as never);
    // The search stalls until its signal aborts, as a stalled slskd search does, or until the test lets it go.
    search = jest.spyOn(soulseekService, "searchAndDownloadAlbum").mockImplementation((async (...args: unknown[]) => {
        const signal = args[4] as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
            void held.then(resolve);
            signal?.addEventListener("abort", () =>
                reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), { once: true });
        });
        return { successful: 2, failed: 0, files: [], errors: [] };
    }) as never);
    jest.spyOn(simpleDownloadManager, "startDownload").mockResolvedValue({ success: false } as never);
    jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists").mockResolvedValue({ removed: 0, kept: 0, failed: [] });
    acquire = jest.spyOn(acquisitionService, "acquireAlbum");
});

afterEach(async () => {
    releaseHeld();
    await queue().onAllSettled();
    await downloadJobs.whenIdle();
    queue().concurrency = concurrency;
    jest.restoreAllMocks();
    await prisma.notification.deleteMany({ where: { userId: USER } });
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeClient(redisClient);
    await closeEngineConnections();
});

const weekIn = (status: string) =>
    prisma.discoveryBatch.create({
        data: {
            userId: USER, generationId: randomUUID(), weekStart: new Date("2026-10-12T00:00:00.000Z"),
            targetSongCount: 1, totalAlbums: 1, status,
        },
    });
const failedAlbum = (data: Record<string, unknown>, downloadType: string) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Aphex Twin - Drukqs", type: "album", status: "failed", error: "earlier failure",
            targetMbid: MBID,
            metadata: { downloadType, artistName: "Aphex Twin", albumTitle: "Drukqs", failedAt: "2026-01-01T00:00:00.000Z" },
            ...data,
        },
    });
const statusOf = async (id: string) => (await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).status;

async function until(done: () => boolean | Promise<boolean>) {
    for (let waited = 0; !(await done()); waited += 20) {
        if (waited > 10_000) throw new Error("timed out waiting");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}
/** The work's end, or "still running" once one poll interval and a margin have passed. */
const withinOnePoll = async <T>(work: Promise<T>) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"still running">((resolve) => {
        timer = setTimeout(() => resolve("still running"), WEEK_END_POLL_MS + 2_000);
    });
    try {
        return await Promise.race([work, late]);
    } finally {
        clearTimeout(timer);
    }
};
const weekReadsOverAPoll = async (weekId: string) => {
    const read = jest.spyOn(prisma.discoveryBatch, "findUnique");
    await new Promise((resolve) => setTimeout(resolve, WEEK_END_POLL_MS + 1_000));
    const reads = read.mock.calls.filter(([args]) => (args as { where: { id?: string } }).where.id === weekId).length;
    read.mockRestore();
    return reads;
};

describe("a retried Discover album", () => {
    it("waiting for a queue slot answers at once when its week ends, while the slot is still held", async () => {
        queue().concurrency = 1;
        // Another person's album holds the only slot.
        const other = acquisitionService.acquireAlbum(
            { artistName: "Someone Else", albumTitle: "Their Album", mbid: randomUUID() }, { userId: USER });
        await until(() => search.mock.calls.length === 1);
        const week = await weekIn("downloading");
        const old = await failedAlbum({ discoveryBatchId: week.id }, "discovery");

        const res = await retry(old.id).expect(200);
        await until(() => acquire.mock.calls.length === 2);
        const replacement = acquire.mock.results[1].value as Promise<unknown>;
        expect(await discoverWeeklyService.failBatch(week.id, "Cancelled by user")).toBe(true);

        // The acquisition itself throws the week's stop, which the discover module answers as stopped.
        await expect(withinOnePoll(replacement)).rejects.toThrow("ended");
        expect(search.mock.calls.length).toBe(1);
        expect(await statusOf(res.body.newJobId)).toBe("failed");
        releaseHeld();
        await other;
    });

    it("in its Soulseek search is aborted when its week ends", async () => {
        const week = await weekIn("downloading");
        const old = await failedAlbum({ discoveryBatchId: week.id }, "discovery");

        const res = await retry(old.id).expect(200);
        await until(() => search.mock.calls.length === 1);
        expect(await discoverWeeklyService.failBatch(week.id, "Cancelled by user")).toBe(true);

        const result = acquire.mock.results[0].value as Promise<{ stopped?: true }>;
        expect(await withinOnePoll(result)).toMatchObject({ stopped: true });
        expect(await statusOf(res.body.newJobId)).toBe("failed");
    });

    it("in a week that stays running completes, and the watch asks no more once it is done", async () => {
        const week = await weekIn("downloading");
        const old = await failedAlbum({ discoveryBatchId: week.id }, "discovery");
        releaseHeld();

        const res = await retry(old.id).expect(200);
        await until(async () => (await statusOf(res.body.newJobId)) === "completed");

        expect(await weekReadsOverAPoll(week.id)).toBe(0);
    });
});

it("a retried library album, which has no week, is acquired with no week watch", async () => {
    releaseHeld();
    const old = await failedAlbum({}, "library");

    const res = await retry(old.id).expect(200);
    await until(async () => (await statusOf(res.body.newJobId)) === "completed");

    expect(acquire.mock.calls[0][1]).not.toHaveProperty("signal");
});

it("Soulseek's carry-on of a week's album Lidarr gave up on answers at once when the week ends, waiting for a slot", async () => {
    queue().concurrency = 1;
    const other = acquisitionService.acquireAlbum(
        { artistName: "Someone Else", albumTitle: "Their Album", mbid: randomUUID() }, { userId: USER });
    await until(() => search.mock.calls.length === 1);
    const week = await weekIn("downloading");
    const job = await failedAlbum({ discoveryBatchId: week.id, status: "processing", error: null }, "discovery");
    const carryOn = (simpleDownloadManager as any).lidarrFallback.carryOn(job, { reason: "Every release failed" });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(await discoverWeeklyService.failBatch(week.id, "Cancelled by user")).toBe(true);

    expect(await withinOnePoll(carryOn)).toMatchObject({ stopped: true });
    expect(search.mock.calls.length).toBe(1);
    expect(await statusOf(job.id)).toBe("failed");
    releaseHeld();
    await other;
});
