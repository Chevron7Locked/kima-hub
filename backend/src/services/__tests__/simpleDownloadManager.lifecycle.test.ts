/**
 * Job state on the real test database: a parked download keeps its job waiting and tells the user once, a job that
 * never started fails after ten minutes unless it is held for Lidarr or a manual Soulseek download waiting its turn,
 * and a download Kima runs itself fails after two hours. Settling a job once is the download-jobs module's own test
 * (downloads/__tests__/jobs.test.ts).
 */

import { prisma } from "../../utils/db";
import { simpleDownloadManager } from "../simpleDownloadManager";
import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { config, useMusicFolder } from "../../config";
import { MANUAL_SOULSEEK_TYPE, PROCESS_STARTED_AT, planRetry, retryAlbum, stopOwedOf } from "../downloads/jobs";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const USER = "sdm_life_user";

const job = (id: string, data: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            id,
            userId: USER,
            subject: "Brad Sucks - Guess Who’s a Mess",
            type: "album",
            status: "processing",
            targetMbid: `rg-${id}`,
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" },
            ...data,
        },
    });

const notices = (type: string) => prisma.notification.count({ where: { userId: USER, type } });

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("keeps a parked download's job waiting and says so once", async () => {
    await job("sdm_life_parked", { lidarrRef: "DL-PARKED" });

    expect(await simpleDownloadManager.onImportParked("DL-PARKED", "Tracks missing")).toBe(1);
    expect(await simpleDownloadManager.onImportParked("DL-PARKED", "Tracks missing")).toBe(0);

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_life_parked" } });
    expect(row.status).toBe("processing");
    expect((row.metadata as any).parked).toBe("Tracks missing");
    expect((row.metadata as any).statusText).toBe("Waiting in Lidarr: Tracks missing");
    expect((row.metadata as any).albumTitle).toBe("Guess Who’s a Mess");
    expect(await notices("download_waiting")).toBe(1);
    expect(await notices("download_failed")).toBe(0);
});

it("fails a job that never started after ten minutes, unless it is held for Lidarr", async () => {
    const old = new Date(Date.now() - 11 * 60_000);
    await job("sdm_life_stale", { status: "pending", createdAt: old });
    await job("sdm_life_held", { status: "pending", createdAt: old, metadata: { waitingForLidarr: true } });
    await job("sdm_life_new", { status: "pending" });

    await simpleDownloadManager.checkWaitingJobs(null);

    const status = async (id: string) => (await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).status;
    expect(await status("sdm_life_stale")).toBe("failed");
    expect(await status("sdm_life_held")).toBe("pending");
    expect(await status("sdm_life_new")).toBe("pending");
});

it("counts a retry's replacement from its own creation, not from the resume mark of the job it copies", async () => {
    const failed = await job("sdm_life_failed_resumed", {
        status: "failed",
        metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess", pendingSince: new Date(Date.now() - 3_600_000).toISOString() },
    });
    const plan = planRetry({ ...failed, discoveryBatch: null });
    if (!("kind" in plan) || plan.kind === "pending-track" || plan.kind === "manual") throw new Error("expected an album plan");

    const outcome = await retryAlbum(failed, plan);

    const made = (outcome as { replacement: { id: string } }).replacement;
    expect(await simpleDownloadManager.checkWaitingJobs(null)).toBe(0);
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: made.id } })).status).toBe("pending");
});

it("fails a job that never started holding a Lidarr album owing its stop, so the stuck-work check lets the album go", async () => {
    await job("sdm_life_stale_album", { status: "pending", createdAt: new Date(Date.now() - 11 * 60_000), lidarrAlbumId: 7 });

    expect(await simpleDownloadManager.checkWaitingJobs(null)).toBe(1);

    const stale = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_life_stale_album" } });
    expect(stale.status).toBe("failed");
    expect(stopOwedOf(stale)).toEqual({ reason: "Download never started - timed out", remove: false });
});

it("leaves a manual Soulseek download waiting its turn, however long it has waited", async () => {
    await job("sdm_life_queued_file", {
        type: MANUAL_SOULSEEK_TYPE,
        status: "pending",
        targetMbid: "soulseek:queued-file",
        metadata: { pendingSince: new Date(Date.now() - 3 * 3_600_000).toISOString() },
    });

    expect(await simpleDownloadManager.checkWaitingJobs(null)).toBe(0);

    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_life_queued_file" } })).status).toBe("pending");
});

it("fails a manual Soulseek download left pending by a process that stopped, which the start sweep never reached", async () => {
    await job("sdm_life_left_file", {
        type: MANUAL_SOULSEEK_TYPE,
        status: "pending",
        targetMbid: "soulseek:left-file",
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
        metadata: {},
    });
    await job("sdm_life_mine_file", { type: MANUAL_SOULSEEK_TYPE, status: "pending", targetMbid: "soulseek:mine-file", metadata: {} });

    expect(await simpleDownloadManager.checkWaitingJobs(null)).toBe(1);

    const left = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_life_left_file" } });
    expect(left).toMatchObject({
        status: "failed", error: "Download stopped when Kima restarted - search Soulseek for the file again",
    });
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_life_mine_file" } })).status).toBe("pending");
});

describe("the partial files of a manual download the sweeps fail", () => {
    const longAgo = new Date("2020-01-01T00:00:00.000Z");
    const file = { username: "peer", fullPath: "s\\a.flac", filename: "a.flac", size: 0, artist: "Low", album: "Things" };
    const manual = (id: string, data: Record<string, unknown> = {}) => job(id, {
        type: MANUAL_SOULSEEK_TYPE, targetMbid: `soulseek:${id}`, metadata: { manualFile: file }, ...data,
    });
    const startFolder = config.music.musicPath;
    let music: string;
    let albumFolder: string;
    // A partial file in the album's folder, last written at `written`.
    const partFile = (written: Date) => {
        const name = path.join(albumFolder, `.${randomUUID()}.part`);
        fs.writeFileSync(name, "x");
        fs.utimesSync(name, written, written);
        return name;
    };

    beforeEach(() => {
        music = fs.mkdtempSync(path.join(os.tmpdir(), "sdm-life-parts-"));
        useMusicFolder(music);
        albumFolder = path.join(music, "Low", "Things");
        fs.mkdirSync(albumFolder, { recursive: true });
    });

    afterEach(() => {
        useMusicFolder(startFolder);
        fs.rmSync(music, { recursive: true, force: true });
    });

    it.each([
        ["left behind", { status: "pending", createdAt: longAgo }],
        ["stalled", { startedAt: new Date(Date.now() - 3 * 3_600_000) }],
    ])("of a download %s are removed, those written since this process started are kept", async (_name, data) => {
        const dead = partFile(longAgo);
        const live = partFile(new Date(PROCESS_STARTED_AT.getTime() + 1000));
        await manual("sdm_life_parts", data);

        expect(await simpleDownloadManager.checkWaitingJobs(null)).toBe(1);

        expect(fs.existsSync(dead)).toBe(false);
        expect(fs.existsSync(live)).toBe(true);
    });

    it("are left when no manual download failed", async () => {
        const dead = partFile(longAgo);
        await manual("sdm_life_parts_mine", { status: "pending" });
        await job("sdm_life_parts_album", { createdAt: longAgo, startedAt: longAgo, type: "album", lidarrAlbumId: 5 });

        expect(await simpleDownloadManager.checkWaitingJobs(null)).toBe(0);

        expect(fs.existsSync(dead)).toBe(true);
    });
});

it("fails a download Kima runs itself after 2 hours, with Lidarr off too", async () => {
    await job("sdm_life_stalled", { startedAt: new Date(Date.now() - 3 * 3_600_000) });

    expect(await simpleDownloadManager.checkWaitingJobs(null)).toBe(1);

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_life_stalled" } });
    expect(row).toMatchObject({ status: "failed", error: "Download took over 2 hours - try again" });
});

it("fails held downloads when Lidarr is turned off", async () => {
    await job("sdm_life_held_off", { status: "pending", metadata: { waitingForLidarr: true } });
    expect(await simpleDownloadManager.failHeldDownloads()).toBe(1);
    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: "sdm_life_held_off" } });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("Lidarr is turned off");
});

it("leaves a download another user's job shares when one user cancels", async () => {
    const OTHER = "sdm_life_other";
    await prisma.user.deleteMany({ where: { id: OTHER } });
    await prisma.user.create({ data: { id: OTHER, username: OTHER, passwordHash: "x", role: "user", tokenVersion: 0 } });
    try {
        const mine = await job("sdm_life_cancel_mine", { lidarrRef: "DL-SHARED", lidarrAlbumId: 39 });
        await prisma.downloadJob.create({
            data: {
                id: "sdm_life_cancel_theirs", userId: OTHER, subject: "Brad Sucks - Guess Who’s a Mess", type: "album",
                status: "processing", targetMbid: "rg-shared", lidarrRef: "DL-SHARED", lidarrAlbumId: 39, metadata: {},
            },
        });

        await simpleDownloadManager.cancelJobs([mine]);

        expect(await prisma.handledDownload.count({ where: { downloadId: "DL-SHARED" } })).toBe(0);
    } finally {
        await prisma.downloadJob.deleteMany({ where: { userId: OTHER } });
        await prisma.user.deleteMany({ where: { id: OTHER } });
    }
});
