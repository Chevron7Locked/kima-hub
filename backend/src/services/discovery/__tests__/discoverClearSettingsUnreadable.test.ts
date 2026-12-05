/**
 * Clearing a Discover album whose Lidarr id Kima does not know, when Lidarr's settings cannot be read: Kima cannot
 * rule out that Lidarr holds it, so nothing is cleared and no file is deleted. Real database, real files in a
 * temporary music folder; the Lidarr address answers nothing, and nothing should ask it.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { prisma } from "../../../utils/db";
import { config, useMusicFolder } from "../../../config";
import * as systemSettings from "../../../utils/systemSettings";
import { lidarrService } from "../../lidarr";
import { clearDiscoverAlbum } from "../discoverClearing";
import { logger } from "../../../utils/logger";
import { useLidarr, useNoLidarr } from "../../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";

const MARK = "zz-clear-settings-unreadable";
const USER = `${MARK}-user`;
const RG = "8f0e4b6a-2c1d-4e3f-9a5b-7c6d5e4f3a21";
const SONG = "Low/The Curtain Hits the Cast/01.flac";
const originalFolder = config.music.musicPath;
let music = "";

async function cleanup() {
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
    await prisma.track.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.album.deleteMany({ where: { identityKey: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { identityKey: { startsWith: MARK } } });
    await prisma.user.deleteMany({ where: { id: USER } });
}

/** A scanned Discover album that Soulseek fetched for a week: its file on disk and its finished download job. */
async function soulseekAlbum() {
    fs.mkdirSync(path.dirname(path.join(music, SONG)), { recursive: true });
    fs.writeFileSync(path.join(music, SONG), "audio");
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user" } });
    const artist = await prisma.artist.create({ data: { name: "Low", identityKey: `${MARK}-artist` } });
    const album = await prisma.album.create({
        data: { rgMbid: RG, identityKey: `${MARK}-album`, primaryType: "Album", title: "The Curtain Hits the Cast", artistId: artist.id, location: "DISCOVER" },
    });
    await prisma.track.create({
        data: { title: `${MARK} song`, albumId: album.id, trackNo: 1, duration: 100, filePath: SONG, fileModified: new Date(), fileSize: 5 },
    });
    const batch = await prisma.discoveryBatch.create({ data: { userId: USER, weekStart: new Date("2026-11-30"), targetSongCount: 10, status: "completed" } });
    await prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Low - The Curtain Hits the Cast", type: "album", status: "completed", targetMbid: RG,
            discoveryBatchId: batch.id, metadata: { currentSource: "soulseek", artistName: "Low", albumTitle: "The Curtain Hits the Cast" },
        },
    });
    return album;
}

const target = { rgMbid: RG, artistName: "Low", albumTitle: "The Curtain Hits the Cast", artistMbid: null, lidarrAlbumId: null, suggestionIds: [] };

beforeEach(async () => {
    music = fs.mkdtempSync(path.join(os.tmpdir(), `${MARK}-`));
    useMusicFolder(music);
    await cleanup();
    await useLidarr("http://127.0.0.1:1");
});

afterEach(async () => {
    jest.restoreAllMocks();
    useMusicFolder(originalFolder);
    fs.rmSync(music, { recursive: true, force: true });
});

afterAll(async () => {
    await cleanup();
    await useNoLidarr();
    await closeEngineConnections();
});

it("keeps the album and its files, saying the settings could not be read, when Lidarr's settings read fails", async () => {
    const album = await soulseekAlbum();
    lidarrService.reinitialize();
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    jest.spyOn(systemSettings, "getSystemSettings").mockRejectedValueOnce(new Error("Can't reach database server"));

    const result = await clearDiscoverAlbum(target);

    expect(result).toEqual({ cleared: false, reason: expect.stringMatching(/^Lidarr's settings could not be read/) });
    expect(fs.existsSync(path.join(music, SONG))).toBe(true);
    expect(await prisma.album.count({ where: { id: album.id } })).toBe(1);
});

it("deletes a Soulseek album's files and clears it with Lidarr cleanly off", async () => {
    const album = await soulseekAlbum();
    await useNoLidarr();

    expect(await clearDiscoverAlbum(target)).toEqual({ cleared: true });
    expect(fs.existsSync(path.join(music, SONG))).toBe(false);
    expect(await prisma.album.count({ where: { id: album.id } })).toBe(0);
});
