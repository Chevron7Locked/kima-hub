/**
 * Importing a playlist downloads in three places, and each is acquisition: quick import picks every missing
 * album, a queued import downloads the albums chosen when it was queued, and building the playlist retries each
 * unmatched song through Soulseek. A member may do none of them while member downloads are off; the playlist is
 * still made. Real database and Redis; the playlist fetch, the matching part, Soulseek and Deezer's preview lookup
 * are stubbed.
 */
jest.mock("../soulseek", () => ({
    soulseekService: { isConnected: jest.fn(), searchTrack: jest.fn(), downloadBestMatch: jest.fn() },
}));
jest.mock("../playlistImport/matching", () => ({
    ...jest.requireActual("../playlistImport/matching"),
    previewOfTracklist: jest.fn(),
    pendingTracksOf: jest.fn(),
}));

import { prisma } from "../../utils/db";
import { redisClient, waitForRedisReady } from "../../utils/redis";
import { invalidateSystemSettingsCache } from "../../utils/systemSettings";
import { deezerService } from "../deezer";
import { soulseekService } from "../soulseek";
import { eventBus, type SSEEvent } from "../eventBus";
import { playlistImportService } from "../playlistImport";
import * as matching from "../playlistImport/matching";

const MEMBER = "zz-import-member";
const ADMIN = "zz-import-admin";
const URL = "https://www.deezer.com/playlist/90210";
const preview = {
    playlist: { id: "90210", name: "Road trip" },
    summary: { total: 2, inLibrary: 0, downloadable: 2 },
    albumsToDownload: [{ albumMbid: "mbid-a", spotifyAlbumId: "sp-a", tracksNeeded: [{}] }],
};
const UNMATCHED = {
    artist: "Nobody Here",
    title: "A Song No Library Has",
    album: "Unknown Album",
    albumMbid: null,
    artistMbid: null,
    preMatchedTrackId: null,
    isrc: null,
};
const soulseek = soulseekService as unknown as Record<"isConnected" | "searchTrack" | "downloadBestMatch", jest.Mock>;
const service = playlistImportService as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;

/** A quick import's job, and the albums it hands to the import that follows it. */
async function quickImportFor(userId: string, from: typeof preview = preview): Promise<{ jobId: string; albums: string[] }> {
    jest.spyOn(deezerService, "getPlaylist").mockResolvedValue({ id: "90210", title: "Road trip", tracks: [] } as never);
    // quickImport asks Deezer for the playlist's name; this test is about who may download, so it gets none.
    jest.spyOn(deezerService, "getPlaylistName").mockResolvedValue(null);
    (matching.previewOfTracklist as jest.Mock).mockResolvedValue(from);
    (matching.pendingTracksOf as jest.Mock).mockReturnValue([]);
    const processImport = jest.spyOn(playlistImportService as never, "processImport").mockResolvedValue(undefined as never);
    const { jobId } = await playlistImportService.quickImport(URL, userId);
    await playlistImportService.processQuickImportFromQueue(jobId, URL);
    expect(processImport).toHaveBeenCalledTimes(1);
    // The preview goes to the import directly; nothing reads a cached copy, so none is kept.
    expect(await redisClient.get(`import:preview:${jobId}`)).toBeNull();
    return { jobId, albums: (processImport.mock.calls[0] as unknown[])[1] as string[] };
}

/** A queued import with one album chosen: the albums it downloads, and the song and album counts it shows. */
async function queuedImportFor(userId: string): Promise<{ albums: string[]; albumsTotal: number; tracksDownloadable: number }> {
    const id = `zz-queued-${userId}`;
    // A previous run's cached copy of this job would be read before the row made here.
    await redisClient.del(`import:job:${id}`);
    await prisma.spotifyImportJob.create({
        data: { id, userId, spotifyPlaylistId: "90210", playlistName: "Road trip", status: "pending", albumsTotal: 1, tracksDownloadable: 1, tracksTotal: 1, pendingTracks: [] },
    });
    await redisClient.setex(`import:preview:${id}`, 60, JSON.stringify(preview));
    const processImport = jest.spyOn(playlistImportService as never, "processImport").mockResolvedValue(undefined as never);
    await playlistImportService.processImportFromQueue(id, ["mbid-a"]);
    expect(processImport).toHaveBeenCalledTimes(1);
    const [job, albums] = processImport.mock.calls[0] as unknown as [{ albumsTotal: number; tracksDownloadable: number }, string[]];
    return { albums, albumsTotal: job.albumsTotal, tracksDownloadable: job.tracksDownloadable };
}

/**
 * Runs an import with no albums chosen through the real playlist build, and waits for its retry of the unmatched song.
 */
async function importWithoutAlbums(userId: string): Promise<void> {
    jest.spyOn(deezerService, "getTrackPreview").mockResolvedValue(null);
    const retry = jest.spyOn(playlistImportService as never, "autoRetryPendingTracks");
    const now = new Date();
    // The import is open in the database, as the worker finds it: a worker never starts one that was stopped or is
    // gone.
    const id = `zz-import-${userId}`;
    await prisma.spotifyImportJob.deleteMany({ where: { id } });
    await prisma.spotifyImportJob.create({
        data: { id, userId, spotifyPlaylistId: "90210", playlistName: `zz road trip ${userId}`, status: "pending", albumsTotal: 0, tracksTotal: 1, pendingTracks: [UNMATCHED] as never },
    });
    await service.processImport(
        {
            id: `zz-import-${userId}`, userId, spotifyPlaylistId: "90210", playlistName: `zz road trip ${userId}`, status: "pending",
            progress: 0, albumsTotal: 0, albumsCompleted: 0, tracksMatched: 0, tracksTotal: 1, tracksDownloadable: 0,
            createdPlaylistId: null, error: null, sourceUrl: null, createdAt: now, updatedAt: now, pendingTracks: [UNMATCHED],
        },
        [],
        preview,
    );
    expect(retry).toHaveBeenCalledTimes(1);
    // The retry runs after the playlist is saved, without being awaited; wait for it here.
    await retry.mock.results[0].value;
}

/** The test users and, by cascade, their imports and playlists. */
const removeUsers = () => prisma.user.deleteMany({ where: { id: { in: [MEMBER, ADMIN] } } });

beforeAll(async () => {
    await waitForRedisReady();
    await removeUsers();
    // A rerun within the minute finds the previous run's previews; they expire on their own otherwise.
    await redisClient.del(`import:preview:zz-queued-${MEMBER}`, `import:preview:zz-queued-${ADMIN}`);
    for (const [id, role] of [[MEMBER, "user"], [ADMIN, "admin"]] as const) {
        await prisma.user.create({ data: { id, username: id, passwordHash: "x", role } });
    }
    await prisma.systemSettings.upsert({
        where: { id: "default" },
        create: { id: "default", allowMemberAcquire: false, musicPath: "/music" },
        update: { allowMemberAcquire: false, musicPath: "/music" },
    });
    invalidateSystemSettingsCache();
});

beforeEach(() => {
    soulseek.isConnected.mockReset().mockReturnValue(true);
    soulseek.searchTrack.mockReset().mockResolvedValue({ found: true, allMatches: [{ file: "a.flac" }] });
    soulseek.downloadBestMatch.mockReset().mockResolvedValue({ success: false, error: "stubbed" });
});

afterEach(() => jest.restoreAllMocks());

// Redis is closed by the test setup before this runs; the previews expire within the minute.
afterAll(removeUsers);

describe("quick import", () => {
    it("hands no albums on for a member while member downloads are off", async () => {
        expect((await quickImportFor(MEMBER)).albums).toEqual([]);
    });

    it("hands every missing album on for an admin", async () => {
        expect((await quickImportFor(ADMIN)).albums).toEqual(["mbid-a"]);
    });

    it("hands two editions of one album on once, and counts it once", async () => {
        const editions = { ...preview, albumsToDownload: [
            { albumMbid: "mbid-a", spotifyAlbumId: "sp-a", tracksNeeded: [{}] },
            { albumMbid: "mbid-a", spotifyAlbumId: "sp-a-deluxe", tracksNeeded: [{}] },
        ] };
        const { jobId, albums } = await quickImportFor(ADMIN, editions);
        expect(albums).toEqual(["mbid-a"]);
        expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: jobId } })).albumsTotal).toBe(1);
    });
});

describe("a queued import", () => {
    it("drops the chosen albums for a member whose downloads were switched off after queueing", async () => {
        expect(await queuedImportFor(MEMBER)).toEqual({ albums: [], albumsTotal: 0, tracksDownloadable: 0 });
    });

    it("downloads them for an admin", async () => {
        expect(await queuedImportFor(ADMIN)).toEqual({ albums: ["mbid-a"], albumsTotal: 1, tracksDownloadable: 1 });
    });
});

describe("an import whose user is gone", () => {
    it("may start no downloads", async () => {
        expect(await service.importerMayAcquire("zz-import-deleted-user")).toBe(false);
    });
});

describe("an import's unmatched songs", () => {
    it("are never searched or downloaded for a member, and stay on the playlist as pending", async () => {
        const heard: SSEEvent[] = [];
        const stop = eventBus.subscribe(MEMBER, { send: (event) => (heard.push(event), true) });
        await importWithoutAlbums(MEMBER).finally(stop);

        expect(soulseek.searchTrack).not.toHaveBeenCalled();
        expect(soulseek.downloadBestMatch).not.toHaveBeenCalled();
        const playlist = await prisma.playlist.findFirst({ where: { userId: MEMBER }, select: { id: true, pendingTracks: { select: { spotifyTitle: true } } } });
        expect(playlist?.pendingTracks.map((t) => t.spotifyTitle)).toEqual([UNMATCHED.title]);
        // The new playlist reaches the importer's open devices.
        expect(heard.filter((e) => e.type === "playlist:updated").map((e) => e.payload)).toEqual([{ playlistId: playlist?.id, deleted: false }]);
    });

    it("are searched for and downloaded for an admin", async () => {
        await importWithoutAlbums(ADMIN);

        expect(soulseek.searchTrack).toHaveBeenCalledWith(UNMATCHED.artist, UNMATCHED.title, undefined);
        expect(soulseek.downloadBestMatch).toHaveBeenCalledTimes(1);
    });
});
