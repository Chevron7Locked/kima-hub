/**
 * A manual Soulseek download is saved under the music folder as artist/album/file, with names the listener and the
 * peer chose made safe: never outside the music folder, and real names (an ellipsis, a leading dot) kept as they are.
 * Real database, router and tokens; the Soulseek client and settings are stood in for.
 */
const mockDownloadInSlot = jest.fn();
jest.mock("../../services/soulseek", () => ({
    soulseekService: { isAvailable: jest.fn().mockResolvedValue(true), downloadInSlot: (...a: unknown[]) => mockDownloadInSlot(...a) },
}));
jest.mock("../../workers/scanRequest", () => ({ requestScan: jest.fn().mockResolvedValue({ queued: true }) }));

import express from "express";
import request from "supertest";
import path from "path";
import { prisma } from "../../utils/db";
import { generateToken } from "../../middleware/auth";
import soulseekRoutes from "../soulseek";
import { config, useMusicFolder } from "../../config";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";
import * as downloadJobs from "../../services/downloads/jobs";

const startFolder = config.music.musicPath;

const ADMIN = "zz-slsk-dlpath-admin";
const app = mountAsServer(express().use(express.json()), "/soulseek", soulseekRoutes, "/api/soulseek");
const asAdmin = `Bearer ${generateToken({ id: ADMIN, username: ADMIN, role: "admin", tokenVersion: 0 })}`;

beforeAll(async () => {
    useMusicFolder("/srv/music");
    await prisma.user.create({ data: { id: ADMIN, username: ADMIN, passwordHash: "x", role: "admin", tokenVersion: 0 } });
});

beforeEach(() => mockDownloadInSlot.mockReset().mockResolvedValue({ success: false, error: "stand-in" }));

// The download ends in the background: wait for its job to settle, then remove it, so each test starts with no jobs.
afterEach(async () => {
    const running = () => prisma.downloadJob.count({ where: { userId: ADMIN, status: { in: downloadJobs.ACTIVE_STATUSES } } });
    while ((await running()) > 0) await new Promise((r) => setTimeout(r, 20));
    await downloadJobs.whenIdle();
    await prisma.downloadJob.deleteMany({ where: { userId: ADMIN } });
});

afterAll(async () => {
    useMusicFolder(startFolder);
    await prisma.downloadJob.deleteMany({ where: { userId: ADMIN } });
    await prisma.user.deleteMany({ where: { id: ADMIN } });
    await prisma.$disconnect();
});

const download = (body: Record<string, unknown>) =>
    request(app).post("/soulseek/download").set("Authorization", asAdmin).send({ username: "peer", ...body });
/** The peer file and destination of the download, once it starts in the background. */
const started = async () => {
    while (mockDownloadInSlot.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
    return mockDownloadInSlot.mock.calls[0] as [Record<string, unknown>, string];
};
const savedTo = async () => (await started())[1];

it("saves as artist/album/file under the music folder, keeping real names", async () => {
    expectLog("warn");
    await download({ filepath: "share\\Trail of Dead\\Source Tags\\01 - Days.flac", artist: "...And You Will Know Us", album: ".hack", filename: "01 - Days.flac" });
    expect(await savedTo()).toBe(path.join("/srv/music", "...And You Will Know Us", ".hack", "01 - Days.flac"));
});

it.each([
    [{ artist: "..", album: "..", filename: "x.flac" }],
    [{ artist: "../..", album: "etc", filename: "passwd" }],
    [{ artist: "a", album: "b", filename: ".." }],
])("never saves outside the music folder (%p)", async (names) => {
    expectLog("warn");
    await download({ filepath: "x", ...names });
    expect((await savedTo()).startsWith(path.resolve("/srv/music") + path.sep)).toBe(true);
});

it("takes the file name from the peer's path when none is given", async () => {
    expectLog("warn");
    await download({ filepath: "share\\Low\\Things\\03 Sunflower.flac", artist: "Low", album: "Things" });
    expect(await savedTo()).toBe(path.join("/srv/music", "Low", "Things", "03 Sunflower.flac"));
    expect((await started())[0]).toMatchObject({ username: "peer", filename: "03 Sunflower.flac" });
});

it("names the file track.mp3 when the peer's path ends in a slash and no name is given", async () => {
    expectLog("warn");
    await download({ filepath: "share/Low/Things/", artist: "Low", album: "Things" });
    expect(await savedTo()).toBe(path.join("/srv/music", "Low", "Things", "track.mp3"));
});

it.each(["artist", "title", "album", "filename"])("refuses a %s that is not text, opening no job", async (field) => {
    expectLog("warn");
    const res = await download({ filepath: "share\\Low\\Things\\03 Sunflower.flac", artist: "Low", [field]: {} });
    expect(res.status).toBe(400);
    expect(await prisma.downloadJob.count({ where: { userId: ADMIN } })).toBe(0);
    expect(mockDownloadInSlot).not.toHaveBeenCalled();
});
