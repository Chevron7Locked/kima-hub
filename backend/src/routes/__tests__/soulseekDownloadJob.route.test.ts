/**
 * A manual Soulseek download answers at once with its job, and the download goes on in the background, as many at a
 * time as the concurrent downloads setting says (4 with no settings stored, a saved change applying at once): a job
 * waiting its turn reads pending, and processing once its download starts. The job ends through the download-job
 * module: complete or fail, once, telling the user through the notification policy (one tray row) and the event bus
 * (one event). A job whose download did not reach a file fails with the reason. Real database, router and
 * notification policy; the Soulseek client stands in.
 */
const mockDownloadInSlot = jest.fn();
jest.mock("../../services/soulseek", () => ({
    soulseekService: { isAvailable: jest.fn().mockResolvedValue(true), downloadInSlot: (...a: unknown[]) => mockDownloadInSlot(...a) },
}));
jest.mock("../../workers/scanRequest", () => ({ requestScan: jest.fn().mockResolvedValue({ queued: true }) }));

import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import { prisma } from "../../utils/db";
import { generateToken } from "../../middleware/auth";
import soulseekRoutes from "../soulseek";
import notificationRoutes from "../notifications";
import { config, useMusicFolder } from "../../config";
import { eventBus } from "../../services/eventBus";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";
import * as downloadJobs from "../../services/downloads/jobs";
import { invalidateSystemSettingsCache, saveSystemSettings } from "../../utils/systemSettings";

const startFolder = config.music.musicPath;
const ADMIN = "zz-slsk-job-admin";
const app = mountAsServer(express().use(express.json()), "/soulseek", soulseekRoutes, "/api/soulseek");
const retryApp = mountAsServer(express().use(express.json()), "/notifications", notificationRoutes, "/api/notifications");
const asAdmin = `Bearer ${generateToken({ id: ADMIN, username: ADMIN, role: "admin", tokenVersion: 0 })}`;
const OTHER = "zz-slsk-job-other";
const asOther = `Bearer ${generateToken({ id: OTHER, username: OTHER, role: "admin", tokenVersion: 0 })}`;
let folder: string;

type Transfer = { success: boolean; error?: string };
/** The finish of every transfer the running test holds; the test ends them, and `afterEach` any it left. */
const held: Array<(result: Transfer) => void> = [];
const holdTransfer = () => new Promise<Transfer>((resolve) => held.push(resolve));
/** Set once the test is over, so a test that timed out sends no more requests while its cleanup runs. */
let testOver = false;
/** Room for 204 requests one after another, each writing to the database, in a run loaded with other files. */
const FULL_QUEUE_TEST_MS = 30_000;
// Every test, so one that waits twice for a download to start fails with that message, not Jest's timeout.
jest.setTimeout(FULL_QUEUE_TEST_MS);

/** Requests sent and not yet answered: a test that timed out may leave one, which `afterEach` waits for. */
const inFlight = new Set<Promise<unknown>>();
const download = (filepath = "share\\Low\\Things\\03 Sunflower.flac", username = "peer") => {
    if (testOver) return Promise.reject(new Error("the test is over"));
    const sent = Promise.resolve(request(app).post("/soulseek/download").set("Authorization", asAdmin)
        .send({ username, filepath, artist: "Low", title: "Sunflower", album: "Things" }));
    inFlight.add(sent);
    const answered = () => inFlight.delete(sent);
    sent.then(answered, answered);
    return sent;
};
const theJob = () => prisma.downloadJob.findFirstOrThrow({ where: { userId: ADMIN } });
/** The job once its background download has ended. */
const settledJob = async () => {
    while (downloadJobs.isActive((await theJob()).status)) await new Promise((r) => setTimeout(r, 20));
    await downloadJobs.whenIdle();
    return theJob();
};
/** Waits until no download of the person's is waiting or running. */
const allSettled = async () => {
    const active = () => prisma.downloadJob.count({ where: { userId: ADMIN, status: { in: downloadJobs.ACTIVE_STATUSES } } });
    while ((await active()) > 0) await new Promise((r) => setTimeout(r, 20));
    await downloadJobs.whenIdle();
};
const notices = (type: string) => prisma.notification.count({ where: { userId: ADMIN, type } });
const status = async (id: string) => (await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).status;
/** Asks for `count` downloads of different files, answering their job ids. */
const downloadMany = async (count: number) => {
    const jobIds: string[] = [];
    for (let i = 0; i < count; i++) {
        const res = await download(`share\\Low\\Things\\0${i} Song.flac`);
        expect(res.status).toBe(200);
        jobIds.push(res.body.jobId);
    }
    return jobIds;
};
/** How long `startedDownloads` waits for a download to start in a loaded run; a test may wait twice. */
const START_WAIT_MS = 8_000;
/** Waits until `count` downloads have started, failing if they do not, then a little longer for any that should not. */
const startedDownloads = async (count: number) => {
    const giveUp = Date.now() + START_WAIT_MS;
    while (mockDownloadInSlot.mock.calls.length < count) {
        if (Date.now() > giveUp) {
            throw new Error(`${count} downloads should have started within ${START_WAIT_MS} ms, ${mockDownloadInSlot.mock.calls.length} did`);
        }
        await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 50));
};
const SONG_ID = "zz-slsk-job-song";
/** Puts a file (or, with `asFolder`, a folder) at the song's place and, unless `stray`, a library song on it. */
const fileAtPlace = async ({ stray = false, corrupt = false, asFolder = false } = {}) => {
    fs.mkdirSync(path.join(folder, "Low", "Things"), { recursive: true });
    if (asFolder) fs.mkdirSync(path.join(folder, "Low", "Things", "03 Sunflower.flac"));
    else fs.writeFileSync(path.join(folder, "Low", "Things", "03 Sunflower.flac"), "kept");
    if (stray) return;
    await prisma.artist.create({ data: { id: SONG_ID, name: SONG_ID, normalizedName: SONG_ID, identityKey: SONG_ID } });
    await prisma.album.create({
        data: { id: SONG_ID, rgMbid: SONG_ID, identityKey: SONG_ID, artistId: SONG_ID, title: "Things", primaryType: "Album" },
    });
    await prisma.track.create({
        data: {
            id: SONG_ID, albumId: SONG_ID, title: "Sunflower", trackNo: 3, duration: 60, corrupt,
            filePath: path.join("Low", "Things", "03 Sunflower.flac"), fileModified: new Date(), fileSize: 4,
        },
    });
};
/** Lands a whole file at the destination, as a finished transfer does. */
const landWholeFile = async (_match: unknown, dest: string) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, "downloaded");
    return { success: true };
};
/** The setting as this file found it; undefined when no settings were stored. */
let concurrencyBefore: number | undefined;

beforeAll(async () => {
    concurrencyBefore = (await prisma.systemSettings.findUnique({ where: { id: "default" } }))?.soulseekConcurrentDownloads;
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "slsk-job-"));
    useMusicFolder(folder);
    await prisma.user.deleteMany({ where: { id: { in: [ADMIN, OTHER] } } });
    for (const id of [ADMIN, OTHER]) {
        await prisma.user.create({ data: { id, username: id, passwordHash: "x", role: "admin", tokenVersion: 0 } });
    }
});

/** Ends every download the test left waiting or running, so none runs on into the next test. */
const endTransfers = async () => {
    const refuseHeld = () => held.splice(0).forEach((finish) => finish({ success: false, error: "peer refused" }));
    const mine = { userId: { in: [ADMIN, OTHER] }, status: { in: downloadJobs.ACTIVE_STATUSES } };
    for (let pass = 0; pass < 10; pass++) {
        const active = await prisma.downloadJob.findMany({ where: mine, select: { id: true } });
        if (active.length === 0) break;
        await downloadJobs.cancel(active);
        refuseHeld();
    }
    refuseHeld();
};

beforeEach(async () => {
    testOver = false;
    held.length = 0;
    mockDownloadInSlot.mockReset();
    await saveSystemSettings({ soulseekConcurrentDownloads: 4 });
});

afterEach(async () => {
    testOver = true;
    await Promise.allSettled(inFlight);
    await endTransfers();
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    fs.rmSync(path.join(folder, "Low"), { recursive: true, force: true });
    await prisma.artist.deleteMany({ where: { id: SONG_ID } });
    await prisma.downloadJob.deleteMany({ where: { userId: { in: [ADMIN, OTHER] } } });
    await prisma.notification.deleteMany({ where: { userId: { in: [ADMIN, OTHER] } } });
}, FULL_QUEUE_TEST_MS);

afterAll(async () => {
    // Only this file's field goes back: suites running alongside share the row.
    if (concurrencyBefore === undefined) await prisma.systemSettings.deleteMany({ where: { id: "default" } });
    else {
        await prisma.systemSettings.updateMany({ where: { id: "default" }, data: { soulseekConcurrentDownloads: concurrencyBefore } });
    }
    invalidateSystemSettingsCache();
    useMusicFolder(startFolder);
    fs.rmSync(folder, { recursive: true, force: true });
    await prisma.user.deleteMany({ where: { id: { in: [ADMIN, OTHER] } } });
    await closeEngineConnections();
});

it("refuses a size of the wrong type with a 400, starting no job", async () => {
    expectLog("warn");
    const res = await request(app).post("/soulseek/download").set("Authorization", asAdmin)
        .send({ username: "peer", filepath: "share\\Low\\Things\\03 Sunflower.flac", size: "big" });

    expect([res.status, res.body]).toEqual([400, { error: "size must be a whole number of bytes" }]);
    expect(await prisma.downloadJob.count({ where: { userId: ADMIN } })).toBe(0);
});

it("answers at once with the job, which reads processing once its download starts, before it ends", async () => {
    mockDownloadInSlot.mockReturnValue(holdTransfer());

    const res = await download();

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, jobId: (await theJob()).id });
    await startedDownloads(1);
    expect((await theJob()).status).toBe("processing");
    held[0]({ success: false, error: "peer refused" });
    expect((await settledJob()).status).toBe("failed");
});

it("with no settings stored, runs four downloads at a time, the rest waiting their turn as pending until it comes", async () => {
    mockDownloadInSlot.mockImplementation(holdTransfer);
    await saveSystemSettings({ soulseekConcurrentDownloads: 2 });
    const first = await download("share\\Low\\Things\\First Song.flac");
    expect(first.status).toBe(200);
    const row = await prisma.systemSettings.findUniqueOrThrow({ where: { id: "default" } });
    let jobIds: string[];
    try {
        await prisma.systemSettings.deleteMany({ where: { id: "default" } });
        invalidateSystemSettingsCache();
        jobIds = [first.body.jobId, ...(await downloadMany(4))];
    } finally {
        // Back at once, whatever failed: suites alongside share the row, and one that wrote it meanwhile keeps it.
        try {
            await prisma.systemSettings.upsert({ where: { id: "default" }, create: row, update: {} });
        } finally {
            invalidateSystemSettingsCache();
        }
    }
    await startedDownloads(4);

    expect(mockDownloadInSlot).toHaveBeenCalledTimes(4);
    for (const id of jobIds.slice(0, 4)) expect(await status(id)).toBe("processing");
    expect(await status(jobIds[4])).toBe("pending");
    const repeat = await download("share\\Low\\Things\\03 Song.flac");
    expect(repeat.body).toMatchObject({ success: true, jobId: jobIds[4], message: "Already downloading" });

    held[0]({ success: false, error: "peer refused" });
    await startedDownloads(5);
    expect(await status(jobIds[4])).toBe("processing");
    for (const finish of held) finish({ success: false, error: "peer refused" });
    await allSettled();
});

it("runs as many downloads at a time as the stored concurrent downloads setting says, the next waiting as pending", async () => {
    // Stored with no save in this process, as a value kept from before a restart is.
    const two = { soulseekConcurrentDownloads: 2 };
    await prisma.systemSettings.upsert({ where: { id: "default" }, create: { id: "default", ...two }, update: two });
    invalidateSystemSettingsCache();
    mockDownloadInSlot.mockImplementation(holdTransfer);

    const jobIds = await downloadMany(3);
    await startedDownloads(2);

    expect(mockDownloadInSlot).toHaveBeenCalledTimes(2);
    expect(await status(jobIds[2])).toBe("pending");
    for (const finish of held) finish({ success: false, error: "peer refused" });
    await startedDownloads(3);
    for (const finish of held) finish({ success: false, error: "peer refused" });
    await allSettled();
});

it("starts a waiting download as soon as a save raises the setting, with no restart or new request", async () => {
    await saveSystemSettings({ soulseekConcurrentDownloads: 2 });
    mockDownloadInSlot.mockImplementation(holdTransfer);
    const jobIds = await downloadMany(3);
    await startedDownloads(2);
    expect(await status(jobIds[2])).toBe("pending");

    await saveSystemSettings({ soulseekConcurrentDownloads: 3 });

    await startedDownloads(3);
    expect(mockDownloadInSlot).toHaveBeenCalledTimes(3);
    expect(await status(jobIds[2])).toBe("processing");
    for (const finish of held) finish({ success: false, error: "peer refused" });
    await allSettled();
});

it("refuses a download once 200 wait their turn, starting no job for it", async () => {
    mockDownloadInSlot.mockImplementation(holdTransfer);
    for (let i = 0; i < 204; i++) expect((await download(`share\\Low\\Things\\${i} Song.flac`)).status).toBe(200);

    const refused = await download("share\\Low\\Things\\One Too Many.flac");

    const repeat = await download("share\\Low\\Things\\0 Song.flac");

    expect(refused.status).toBe(429);
    expect(repeat.body).toMatchObject({ success: true, message: "Already downloading" });
    expect(await prisma.downloadJob.count({ where: { userId: ADMIN } })).toBe(204);
    mockDownloadInSlot.mockResolvedValue({ success: false, error: "peer refused" });
    for (const finish of held) finish({ success: false, error: "peer refused" });
    await allSettled();
}, FULL_QUEUE_TEST_MS);

it("answers a second request for the same peer file with the running job, downloading it once", async () => {
    mockDownloadInSlot.mockReturnValue(holdTransfer());

    const [first, second] = await Promise.all([download(), download()]);

    expect(second.body).toMatchObject({ success: true, jobId: first.body.jobId });
    expect(await prisma.downloadJob.count({ where: { userId: ADMIN } })).toBe(1);
    held[0]({ success: false, error: "peer refused" });
    await settledJob();
    expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
});

it("downloads the same file again once the first download has ended; the same person asking from another peer meanwhile gets that download", async () => {
    mockDownloadInSlot.mockResolvedValue({ success: false, error: "peer refused" });
    const first = await download();
    await settledJob();

    mockDownloadInSlot.mockReturnValue(holdTransfer());
    const again = await download();
    const otherPeer = await download(undefined, "another-peer");

    expect(again.body.jobId).not.toBe(first.body.jobId);
    expect(otherPeer.body).toMatchObject({ jobId: again.body.jobId, message: "Already downloading" });
    held[0]({ success: false, error: "peer refused" });
    await allSettled();
    expect(mockDownloadInSlot).toHaveBeenCalledTimes(2);
});

it("answers a library song already at the file's place as in the library, starting no job", async () => {
    await fileAtPlace();

    const res = await download();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, alreadyInLibrary: true, message: "Already in the library" });
    expect(mockDownloadInSlot).not.toHaveBeenCalled();
    expect(await prisma.downloadJob.count({ where: { userId: ADMIN } })).toBe(0);
});

it("answers a library song whose folders differ only in case as in the library", async () => {
    await fileAtPlace();

    const res = await request(app).post("/soulseek/download").set("Authorization", asAdmin).send({
        username: "peer", filepath: "share\\LOW\\things\\03 Sunflower.flac", artist: "LOW", title: "Sunflower", album: "things",
    });

    expect(res.body).toMatchObject({ success: true, alreadyInLibrary: true });
    expect(mockDownloadInSlot).not.toHaveBeenCalled();
});

it("does not take a folder at the file's place for the library song's file", async () => {
    await fileAtPlace({ asFolder: true });
    mockDownloadInSlot.mockResolvedValue({ success: false, error: "peer refused" });

    const res = await download();

    expect(res.body).toMatchObject({ success: true, message: "Download started" });
    expect((await settledJob()).status).toBe("failed");
    expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
});

it.each([
    ["a file no library song has", { stray: true }],
    ["a corrupt song's file", { corrupt: true }],
])("downloads over %s at the file's place", async (_case, place) => {
    await fileAtPlace(place);
    mockDownloadInSlot.mockImplementation(landWholeFile);

    const res = await download();

    expect(res.body).toMatchObject({ success: true, message: "Download started" });
    expect((await settledJob()).status).toBe("completed");
    expect(fs.readFileSync(path.join(folder, "Low", "Things", "03 Sunflower.flac"), "utf8")).toBe("downloaded");
});

it("keeps a library song's file that reached the place while the download ran, completing the job", async () => {
    // As `downloadTrack` does inside `downloadInSlot`: asked just before its file would move into place.
    mockDownloadInSlot.mockImplementation(async (match: unknown, dest: string, _n: number, _skip: boolean,
        options: { keep: () => Promise<boolean> }) => {
        await fileAtPlace();
        return (await options.keep()) ? { success: true } : landWholeFile(match, dest);
    });

    await download();

    expect((await settledJob()).status).toBe("completed");
    expect(fs.readFileSync(path.join(folder, "Low", "Things", "03 Sunflower.flac"), "utf8")).toBe("kept");
});

it("answers another person asking for a file already downloading as queued by another user, starting no job", async () => {
    mockDownloadInSlot.mockReturnValue(holdTransfer());
    await download();

    const res = await request(app).post("/soulseek/download").set("Authorization", asOther)
        .send({ username: "another-peer", filepath: "share\\Low\\Things\\03 Sunflower.flac", artist: "Low", title: "Sunflower", album: "Things" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, alreadyQueued: true, message: "Already queued by another user" });
    expect(await prisma.downloadJob.count({ where: { userId: OTHER } })).toBe(0);
    held[0]({ success: false, error: "peer refused" });
    await allSettled();
    expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
});

it("completes the job once, telling the user and the event bus once each", async () => {
    mockDownloadInSlot.mockImplementation(async (_match: unknown, dest: string) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, "x");
        return { success: true };
    });
    const emit = jest.spyOn(eventBus, "emit");

    await download();

    const job = await settledJob();
    expect(job.status).toBe("completed");
    expect(job.error).toBeNull();
    expect(job.metadata).toMatchObject({ notificationSent: true });
    expect(await notices("download_complete")).toBe(1);
    expect(emit.mock.calls.filter(([e]) => e.type === "download:complete")).toHaveLength(1);
});

it("fails the job with the reason when the file was not written", async () => {
    expectLog("error");
    mockDownloadInSlot.mockResolvedValue({ success: true });

    await download();

    const job = await settledJob();
    expect(job).toMatchObject({ status: "failed", error: "File not written to disk" });
    expect(job.metadata).toMatchObject({ statusText: "File not written to disk", notificationSent: true });
    expect(await notices("download_failed")).toBe(1);
});

it("fails the job with the peer's error when the download fails", async () => {
    mockDownloadInSlot.mockResolvedValue({ success: false, error: "peer refused" });

    await download();

    expect(await settledJob()).toMatchObject({ status: "failed", error: "peer refused" });
    expect(await notices("download_failed")).toBe(1);
});

it("fails the job when the download throws", async () => {
    expectLog("error");
    mockDownloadInSlot.mockRejectedValue(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));

    await download();

    expect(await settledJob()).toMatchObject({ status: "failed", error: "Soulseek could not be reached" });
    expect(await notices("download_failed")).toBe(1);
});

it("refuses a peer or file that is not text, starting nothing", async () => {
    expectLog("warn");

    const res = await request(app).post("/soulseek/download").set("Authorization", asAdmin)
        .send({ username: ["peer"], filepath: { path: "share\\Low\\Things\\03 Sunflower.flac" } });

    expect(res.status).toBe(400);
    expect(mockDownloadInSlot).not.toHaveBeenCalled();
    expect(await prisma.downloadJob.count({ where: { userId: ADMIN } })).toBe(0);
});

it("passes the size of the file the person picked to its transfer, and keeps it for a retry", async () => {
    mockDownloadInSlot.mockResolvedValue({ success: false, error: "peer refused" });

    await request(app).post("/soulseek/download").set("Authorization", asAdmin)
        .send({ username: "peer", filepath: "share\\Low\\Things\\03 Sunflower.flac", size: 31_457_280, artist: "Low" });

    const job = await settledJob();
    expect(mockDownloadInSlot.mock.calls[0][0]).toMatchObject({ size: 31_457_280 });
    expect(downloadJobs.manualFileOf(job)).toMatchObject({ size: 31_457_280 });
});

it.each([["text", "big"], ["negative", -1], ["fractional", 1.5]])(
    "refuses a size that is %s, starting nothing",
    async (_kind, size) => {
        expectLog("warn");

        const res = await request(app).post("/soulseek/download").set("Authorization", asAdmin)
            .send({ username: "peer", filepath: "share\\Low\\Things\\03 Sunflower.flac", size });

        expect(res.status).toBe(400);
        expect(mockDownloadInSlot).not.toHaveBeenCalled();
        expect(await prisma.downloadJob.count({ where: { userId: ADMIN } })).toBe(0);
    }
);

describe("a cancelled, removed or stalled download", () => {
    /** The download's transfer, held until its signal aborts; it then answers cancelled, as the service does. */
    const holdUntilAborted = () => {
        mockDownloadInSlot.mockImplementation((_m: unknown, _d: string, _a: unknown, _s: unknown, options?: { signal?: AbortSignal }) =>
            new Promise((resolve) => {
                options?.signal?.addEventListener("abort", () => resolve({ success: false, error: "Cancelled" }), { once: true });
            }));
    };
    const scansAsked = () => (jest.requireMock("../../workers/scanRequest").requestScan as jest.Mock).mock.calls.length;
    const musicFiles = () => (fs.existsSync(path.join(folder, "Low")) ? fs.readdirSync(path.join(folder, "Low"), { recursive: true }) : [])
        .filter((name) => String(name).endsWith(".flac"));

    beforeEach(() => (jest.requireMock("../../workers/scanRequest").requestScan as jest.Mock).mockClear());

    it.each([
        ["cancel", (id: string) => downloadJobs.cancel([{ id }])],
        ["remove", (id: string) => downloadJobs.remove([{ id }])],
        ["stall", async (id: string) => {
            await prisma.downloadJob.update({ where: { id }, data: { startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
            expect((await downloadJobs.failStalled()).map((job) => job.id)).toContain(id);
            expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).error)
                .toBe("Download took over 2 hours - try again");
        }],
    ])("%s during a transfer stops it, with no file in the music folder and no scan", async (_move, move) => {
        holdUntilAborted();
        const { jobId } = (await download()).body;
        await startedDownloads(1);

        await move(jobId);

        const signal = (mockDownloadInSlot.mock.calls[0][4] as { signal: AbortSignal }).signal;
        expect(signal.aborted).toBe(true);
        await downloadJobs.whenIdle();
        await new Promise((r) => setTimeout(r, 50));
        expect(musicFiles()).toEqual([]);
        expect(scansAsked()).toBe(0);
    });

    it("a transfer that ends after its job was cancelled leaves no file and asks no scan", async () => {
        let land!: () => void;
        mockDownloadInSlot.mockImplementation((_m: unknown, dest: string) => new Promise((resolve) => {
            land = () => {
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.writeFileSync(dest, "x");
                const { dev, ino } = fs.statSync(dest);
                resolve({ success: true, landed: { dev, ino } });
            };
        }));
        const { jobId } = (await download()).body;
        await startedDownloads(1);

        await downloadJobs.cancel([{ id: jobId }]);
        land();

        await new Promise((r) => setTimeout(r, 100));
        expect(musicFiles()).toEqual([]);
        expect(scansAsked()).toBe(0);
        expect(await status(jobId)).toBe("failed");
    });

    it("cancel while still waiting never starts the transfer", async () => {
        await saveSystemSettings({ soulseekConcurrentDownloads: 1 });
        holdUntilAborted();
        const [running, waiting] = await downloadMany(2);
        await startedDownloads(1);

        await downloadJobs.cancel([{ id: waiting }]);
        await downloadJobs.cancel([{ id: running }]);

        await new Promise((r) => setTimeout(r, 100));
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
        await allSettled();
    });

    it.each([
        ["cancel", (ids: string[]) => downloadJobs.cancel(ids.map((id) => ({ id })))],
        ["remove", (ids: string[]) => downloadJobs.remove(ids.map((id) => ({ id })))],
    ])("%s while waiting frees its place in the line at once", async (_move, move) => {
        holdUntilAborted();
        const jobIds: string[] = [];
        for (let i = 0; i < 204; i++) jobIds.push((await download(`share\\Low\\Things\\${i} Song.flac`)).body.jobId);
        expect((await download("share\\Low\\Things\\One Too Many.flac")).status).toBe(429);

        await move(jobIds.slice(4, 14));

        for (let i = 0; i < 10; i++) expect((await download(`share\\Low\\Things\\New ${i}.flac`)).status).toBe(200);
        expect((await download("share\\Low\\Things\\Still Too Many.flac")).status).toBe(429);
        const active = await prisma.downloadJob.findMany({
            where: { userId: ADMIN, status: { in: downloadJobs.ACTIVE_STATUSES } }, select: { id: true },
        });
        await downloadJobs.cancel(active);
        await allSettled();
    }, FULL_QUEUE_TEST_MS);
});

describe("a retried manual download", () => {
    const retry = (id: string) => request(retryApp).post(`/notifications/downloads/${id}/retry`).set("Authorization", asAdmin);
    const failedDownload = async () => {
        mockDownloadInSlot.mockResolvedValueOnce({ success: false, error: "peer refused" });
        const { jobId } = (await download()).body;
        await settledJob();
        return jobId as string;
    };

    it("fetches the same file from the same peer to the same place, and a repeat answers that one download", async () => {
        const failedId = await failedDownload();
        mockDownloadInSlot.mockReturnValue(holdTransfer());

        const res = await retry(failedId);

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true });
        expect(res.body.newJobId).not.toBe(failedId);
        await startedDownloads(2);
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(2);
        const [first, again] = mockDownloadInSlot.mock.calls;
        expect(again[0]).toMatchObject({ username: "peer", fullPath: "share\\Low\\Things\\03 Sunflower.flac", filename: "03 Sunflower.flac" });
        expect(again[1]).toBe(first[1]);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: res.body.newJobId } }))
            .toMatchObject({ subject: "Low - Sunflower", status: "processing" });
        expect((await download()).body).toMatchObject({ jobId: res.body.newJobId, message: "Already downloading" });
        expect((await retry(failedId)).body).toEqual({ success: true, newJobId: res.body.newJobId, deduplicated: true });
        held[0]({ success: false, error: "peer refused" });
        await allSettled();
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(2);
    });

    it("answers a library song that has reached the place since as in the library, taking the failed download off the list", async () => {
        const failedId = await failedDownload();
        await fileAtPlace();

        const res = await retry(failedId);

        expect(res.body).toEqual({ success: true, alreadyInLibrary: true });
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: failedId } })).toMatchObject({ cleared: true });
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
    });

    it("answers a file another person is downloading as queued by them, keeping the failed download to retry", async () => {
        const failedId = await failedDownload();
        mockDownloadInSlot.mockReturnValue(holdTransfer());
        await request(app).post("/soulseek/download").set("Authorization", asOther)
            .send({ username: "peer", filepath: "share\\Low\\Things\\03 Sunflower.flac", artist: "Low", title: "Sunflower", album: "Things" });

        const res = await retry(failedId);

        expect(res.body).toEqual({ success: true, alreadyQueued: true });
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: failedId } })).toMatchObject({ status: "failed", cleared: false });
        held[0]({ success: false, error: "peer refused" });
        while (await prisma.downloadJob.count({ where: { userId: OTHER, status: { in: downloadJobs.ACTIVE_STATUSES } } })) {
            await new Promise((r) => setTimeout(r, 20));
        }
        await downloadJobs.whenIdle();
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(2);

        mockDownloadInSlot.mockResolvedValue({ success: false, error: "peer refused" });
        const again = await retry(failedId);
        expect(again.body).toMatchObject({ success: true, newJobId: expect.any(String) });
        await startedDownloads(3);
        while (await prisma.downloadJob.count({ where: { id: again.body.newJobId, status: { in: downloadJobs.ACTIVE_STATUSES } } })) {
            await new Promise((r) => setTimeout(r, 20));
        }
        await downloadJobs.whenIdle();
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(3);
    });

    it("answers the download of the same file already running, starting no second one", async () => {
        const failedId = await failedDownload();
        mockDownloadInSlot.mockReturnValue(holdTransfer());
        const { jobId: runningId } = (await download()).body;

        const res = await retry(failedId);

        expect(res.body).toMatchObject({ success: true, newJobId: runningId, deduplicated: true });
        held[0]({ success: false, error: "peer refused" });
        await allSettled();
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(2);
    });

    it("refuses with 429 once 200 wait their turn, leaving the failed download to retry later", async () => {
        const failedId = await failedDownload();
        mockDownloadInSlot.mockImplementation(holdTransfer);
        for (let i = 0; i < 204; i++) expect((await download(`share\\Low\\Things\\${i} Song.flac`)).status).toBe(200);

        const res = await retry(failedId);

        expect(res.status).toBe(429);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: failedId } })).toMatchObject({ cleared: false });
        mockDownloadInSlot.mockResolvedValue({ success: false, error: "peer refused" });
        for (const finish of held) finish({ success: false, error: "peer refused" });
        await allSettled();
    }, FULL_QUEUE_TEST_MS);

    it("refuses a download from before its peer file was kept, asking for a new search", async () => {
        const old = await prisma.downloadJob.create({
            data: { userId: ADMIN, subject: "Low - Sunflower", type: downloadJobs.MANUAL_SOULSEEK_TYPE, status: "failed",
                targetMbid: "soulseek:old", metadata: {} },
        });

        const res = await retry(old.id);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "Cannot retry: search Soulseek for the file again" });
        expect(mockDownloadInSlot).not.toHaveBeenCalled();
    });
});
