/**
 * The liked-album move and the suggestion clear, against the real test database. Lidarr is off, and no Discover
 * album here has a Lidarr id, so every clear takes the Soulseek path.
 */
import { discoveryAlbumLifecycle } from "../discoveryAlbumLifecycle";
import { clearSuggestion, reportLidarrFailures, takeAlbumClaimTurn } from "../discoverClearing";
import { prisma } from "../../../utils/db";
import { useLidarr } from "../../../__tests__/helpers/lidarrSettings";

const P = "dlife";
const USER = "dlife_user";
const OTHER = "dlife_other";
const WEEK = new Date(Date.UTC(2026, 9, 19));

async function cleanup() {
    await prisma.downloadJob.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await prisma.discoveryTrack.deleteMany({ where: { discoveryAlbum: { userId: { in: [USER, OTHER] } } } });
    await prisma.discoveryAlbum.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await prisma.ownedAlbum.deleteMany({ where: { artistId: { startsWith: P } } });
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
}

async function discoverAlbum() {
    await prisma.artist.create({ data: { id: `${P}_art`, name: `${P} artist`, normalizedName: `${P} artist`, identityKey: `${P}_ik` } });
    await prisma.album.create({
        data: { id: `${P}_alb`, rgMbid: `${P}_rg`, artistId: `${P}_art`, identityKey: `${P}_ak`, title: `${P} Album`, primaryType: "Album", year: 2024, location: "DISCOVER" },
    });
    // Discover's own download record, as createDiscoveryDownloadJob writes it: without it the album is not Discover's
    // to delete.
    const batch = await prisma.discoveryBatch.create({ data: { userId: USER, weekStart: WEEK, targetSongCount: 10, status: "completed" } });
    await prisma.downloadJob.create({
        data: { userId: USER, subject: `${P} artist - ${P} Album`, type: "album", targetMbid: `${P}_rg`, status: "completed", discoveryBatchId: batch.id, metadata: { currentSource: "soulseek", downloadType: "discovery", artistName: `${P} artist`, albumTitle: `${P} Album` } },
    });
    // The song's file is outside the music root, so a clear refuses to touch it.
    await prisma.track.create({
        data: { id: `${P}_t`, albumId: `${P}_alb`, title: "song", trackNo: 1, duration: 100, filePath: `../${P}-nowhere/01.flac`, fileModified: new Date(), fileSize: 1 },
    });
}

const suggest = (status: "ACTIVE" | "LIKED") =>
    prisma.discoveryAlbum.create({
        data: { userId: USER, rgMbid: `${P}_rg`, artistName: `${P} artist`, albumTitle: `${P} Album`, weekStartDate: WEEK, status },
    });

beforeAll(async () => {
    await cleanup();
});
afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
});
beforeEach(async () => {
    await cleanup();
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x" } });
    await prisma.user.create({ data: { id: OTHER, username: OTHER, passwordHash: "x" } });
    await useLidarr("", { lidarrEnabled: false });
});

describe("moveLikedAlbumToLibrary", () => {
    it("moves the DISCOVER album to the library, marks it liked, and the suggestion MOVED", async () => {
        await discoverAlbum();
        const suggestion = await suggest("LIKED");

        expect(await discoveryAlbumLifecycle.moveLikedAlbumToLibrary(suggestion)).toBe(true);

        expect((await prisma.album.findUnique({ where: { id: `${P}_alb` } }))?.location).toBe("LIBRARY");
        expect(await prisma.ownedAlbum.count({ where: { artistId: `${P}_art`, rgMbid: `${P}_rg`, source: "discovery_liked" } })).toBe(1);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("MOVED");
    });

    it("reports that nothing moved when no scanned album matches, and still marks the suggestion MOVED", async () => {
        const suggestion = await suggest("LIKED");
        expect(await discoveryAlbumLifecycle.moveLikedAlbumToLibrary(suggestion)).toBe(false);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("MOVED");
    });

    it("never moves a library album that only shares the release-group id's name", async () => {
        await discoverAlbum();
        await prisma.album.update({ where: { id: `${P}_alb` }, data: { location: "LIBRARY" } });
        const suggestion = await suggest("LIKED");
        expect(await discoveryAlbumLifecycle.moveLikedAlbumToLibrary(suggestion)).toBe(false);
        expect(await prisma.ownedAlbum.count({ where: { artistId: `${P}_art` } })).toBe(0);
    });
});

describe("clearSuggestion", () => {
    const othersSuggestion = (downloadedAt: Date, weekStartDate = WEEK) =>
        prisma.discoveryAlbum.create({
            data: { userId: OTHER, rgMbid: `${P}_rg`, artistName: `${P} artist`, albumTitle: `${P} Album`, weekStartDate, status: "ACTIVE", downloadedAt },
        });
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

    it("deletes the album, its songs and its Discover records, and marks the suggestion DELETED", async () => {
        await discoverAlbum();
        const suggestion = await suggest("ACTIVE");
        await prisma.discoveryTrack.create({ data: { discoveryAlbumId: suggestion.id, trackId: `${P}_t`, fileName: "01.flac", filePath: "x" } });

        expect(await clearSuggestion(suggestion)).toEqual({ outcome: "cleared" });

        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(0);
        expect(await prisma.track.count({ where: { id: `${P}_t` } })).toBe(0);
        expect(await prisma.discoveryTrack.count({ where: { discoveryAlbumId: suggestion.id } })).toBe(0);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("DELETED");
    });

    it("keeps the album's files while another listener's running week holds it", async () => {
        await discoverAlbum();
        const batch = await prisma.discoveryBatch.create({ data: { userId: OTHER, weekStart: WEEK, targetSongCount: 10, status: "downloading" } });
        await prisma.downloadJob.create({
            data: { userId: OTHER, subject: "x", type: "album", targetMbid: `${P}_rg`, status: "completed", discoveryBatchId: batch.id, metadata: { downloadType: "discovery" } },
        });
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toMatchObject({ outcome: "kept", failure: { reason: "Another Discover week holds this album" } });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
        expect(await prisma.track.count({ where: { id: `${P}_t` } })).toBe(1);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("ACTIVE");
    });

    it("keeps the album's files while another listener's running week suggests it", async () => {
        await discoverAlbum();
        await prisma.discoveryBatch.create({ data: { userId: OTHER, weekStart: WEEK, targetSongCount: 10, status: "scanning" } });
        await othersSuggestion(hoursAgo(5));
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toMatchObject({
            outcome: "kept",
            failure: { reason: "Another listener's Discover week suggests this album" },
        });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
        expect(await prisma.track.count({ where: { id: `${P}_t` } })).toBe(1);
    });

    it("keeps the album's files while another listener's suggestion of it is newer than the stuck-week limit", async () => {
        await discoverAlbum();
        await othersSuggestion(hoursAgo(1));
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toMatchObject({ outcome: "kept" });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
    });

    it("keeps the album's files while another listener's completed week is their live one", async () => {
        await discoverAlbum();
        const liveWeek = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        liveWeek.setUTCHours(0, 0, 0, 0);
        await prisma.discoveryBatch.create({ data: { userId: OTHER, weekStart: liveWeek, targetSongCount: 10, status: "completed" } });
        await othersSuggestion(hoursAgo(5), liveWeek);
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toMatchObject({ outcome: "kept" });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
        expect(await prisma.track.count({ where: { id: `${P}_t` } })).toBe(1);
    });

    it("keeps the album's files while another listener's running week holds it under the same artist and title, with no release id", async () => {
        await discoverAlbum();
        const batch = await prisma.discoveryBatch.create({ data: { userId: OTHER, weekStart: WEEK, targetSongCount: 10, status: "downloading" } });
        await prisma.downloadJob.create({
            data: {
                userId: OTHER, subject: `${P} artist - ${P} Album`, type: "album", targetMbid: null, status: "completed", discoveryBatchId: batch.id,
                metadata: { downloadType: "discovery", artistName: `${P} artist`, albumTitle: `${P} Album` },
            },
        });
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toMatchObject({ outcome: "kept", failure: { reason: "Another Discover week holds this album" } });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
        expect(await prisma.track.count({ where: { id: `${P}_t` } })).toBe(1);
    });

    it("keeps the album's files while another listener's new suggestion names it under another release id", async () => {
        await discoverAlbum();
        await prisma.discoveryAlbum.create({
            data: { userId: OTHER, rgMbid: `${P}_other_rg`, artistName: `${P} artist`, albumTitle: `${P} album`, weekStartDate: WEEK, status: "ACTIVE", downloadedAt: hoursAgo(1) },
        });
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toMatchObject({
            outcome: "kept",
            failure: { reason: "Another listener's Discover week suggests this album" },
        });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
    });

    it("does not keep the album's files for another listener's suggestion of a namesake album", async () => {
        await discoverAlbum();
        await prisma.discoveryAlbum.create({
            data: { userId: OTHER, rgMbid: `${P}_other_rg`, artistName: `${P} artist`, albumTitle: `${P} Other Album`, weekStartDate: WEEK, status: "ACTIVE", downloadedAt: hoursAgo(1) },
        });
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toEqual({ outcome: "cleared" });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(0);
    });

    it("removes the album's files when another listener's suggestion of it is old and its week has ended", async () => {
        await discoverAlbum();
        await prisma.discoveryBatch.create({ data: { userId: OTHER, weekStart: WEEK, targetSongCount: 10, status: "completed" } });
        await othersSuggestion(hoursAgo(5));
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toMatchObject({ outcome: "cleared" });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(0);
        expect(await prisma.track.count({ where: { id: `${P}_t` } })).toBe(0);
    });

    it("leaves the album alone when a like took the suggestion first", async () => {
        await discoverAlbum();
        const suggestion = await suggest("ACTIVE");
        await prisma.discoveryAlbum.update({ where: { id: suggestion.id }, data: { status: "LIKED" } });

        expect(await clearSuggestion(suggestion)).toEqual({ outcome: "skipped" });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("LIKED");
    });

    // A clear that could not delete an album leaves it ACTIVE under its week; a later week can suggest it again.
    const olderWeek = (status: "ACTIVE" | "LIKED", lidarrAlbumId: number | null = null) =>
        prisma.discoveryAlbum.create({
            data: { userId: USER, rgMbid: `${P}_rg`, artistName: `${P} artist`, albumTitle: `${P} Album`, weekStartDate: new Date(Date.UTC(2026, 9, 12)), status, lidarrAlbumId },
        });

    it("takes every week's suggestion of the album at once, so a like cannot keep one while the files go", async () => {
        await discoverAlbum();
        const older = await olderWeek("ACTIVE");
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toEqual({ outcome: "cleared" });
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: older.id } }))?.status).toBe("DELETED");
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("DELETED");
    });

    it("leaves the album alone when a like took another week's suggestion of it first", async () => {
        await discoverAlbum();
        await olderWeek("LIKED");
        const suggestion = await suggest("ACTIVE");

        expect(await clearSuggestion(suggestion)).toEqual({ outcome: "skipped" });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("ACTIVE");
    });

    it("puts every week's suggestion back to ACTIVE when the album is kept", async () => {
        await discoverAlbum();
        const older = await olderWeek("ACTIVE", 77);
        const suggestion = await prisma.discoveryAlbum.create({
            data: { userId: USER, rgMbid: `${P}_rg`, artistName: `${P} artist`, albumTitle: `${P} Album`, weekStartDate: WEEK, status: "ACTIVE", lidarrAlbumId: 77 },
        });

        expect(await clearSuggestion(suggestion)).toMatchObject({ outcome: "kept" });
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: older.id } }))?.status).toBe("ACTIVE");
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("ACTIVE");
    });

    it("a like at the same moment as a clear takes every week's suggestion or none", async () => {
        // As /like claims: in the album's claim turn, every ACTIVE row of the album.
        const like = () =>
            prisma.$transaction(async (tx) => {
                await takeAlbumClaimTurn(tx, USER, `${P}_rg`);
                return tx.discoveryAlbum.updateMany({ where: { userId: USER, rgMbid: `${P}_rg`, status: "ACTIVE" }, data: { status: "LIKED" } });
            });
        for (let round = 0; round < 15; round++) {
            await prisma.discoveryAlbum.deleteMany({ where: { userId: USER } });
            await olderWeek("ACTIVE", 77);
            const suggestion = await prisma.discoveryAlbum.create({
                data: { userId: USER, rgMbid: `${P}_rg`, artistName: `${P} artist`, albumTitle: `${P} Album`, weekStartDate: WEEK, status: "ACTIVE", lidarrAlbumId: 77 },
            });
            const [liked] = await Promise.all([like(), clearSuggestion(suggestion)]);
            const statuses = (await prisma.discoveryAlbum.findMany({ where: { userId: USER } })).map((r) => r.status);
            // Lidarr is off, so the clear keeps the album and puts its claims back: the like then finds both, or
            // neither.
            expect(statuses).toEqual(liked.count === 2 ? ["LIKED", "LIKED"] : ["ACTIVE", "ACTIVE"]);
        }
    });

    it("takes only its own suggestion when it has no release id", async () => {
        const blank = (week: Date) =>
            prisma.discoveryAlbum.create({ data: { userId: USER, rgMbid: "", artistName: "x", albumTitle: "y", weekStartDate: week, status: "ACTIVE" } });
        const other = await blank(new Date(Date.UTC(2026, 9, 12)));
        const suggestion = await blank(WEEK);

        await clearSuggestion(suggestion);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: other.id } }))?.status).toBe("ACTIVE");
    });

    it("keeps everything and puts the suggestion back to ACTIVE when Lidarr (turned off) does not delete", async () => {
        await discoverAlbum();
        const suggestion = await prisma.discoveryAlbum.create({
            data: { userId: USER, rgMbid: `${P}_rg`, artistName: `${P} artist`, albumTitle: `${P} Album`, weekStartDate: WEEK, status: "ACTIVE", lidarrAlbumId: 77 },
        });

        const result = await clearSuggestion(suggestion);
        expect(result).toMatchObject({ outcome: "kept", failure: { reason: "Lidarr is turned off" } });
        expect(await prisma.album.count({ where: { id: `${P}_alb` } })).toBe(1);
        expect(await prisma.track.count({ where: { id: `${P}_t` } })).toBe(1);
        expect((await prisma.discoveryAlbum.findUnique({ where: { id: suggestion.id } }))?.status).toBe("ACTIVE");
    });
});

describe("the tray row for albums a clear did not delete", () => {
    const trayOf = async () =>
        (await prisma.notification.findUnique({ where: { userId_groupKey: { userId: USER, groupKey: `discover-clear-lidarr:${USER}` } } }))!;

    it("lists an album another listener's week keeps apart, with no 'try once more'", async () => {
        await discoverAlbum();
        const batch = await prisma.discoveryBatch.create({ data: { userId: OTHER, weekStart: WEEK, targetSongCount: 10, status: "downloading" } });
        await prisma.downloadJob.create({
            data: { userId: OTHER, subject: "x", type: "album", targetMbid: `${P}_rg`, status: "completed", discoveryBatchId: batch.id, metadata: { downloadType: "discovery" } },
        });
        await suggest("ACTIVE");

        const { lidarrFailed } = await discoveryAlbumLifecycle.clearDiscover(USER);
        await reportLidarrFailures(USER, lidarrFailed, { complete: true });

        const tray = await trayOf();
        expect(tray.message).toContain(`${P} artist - ${P} Album`);
        expect(tray.message).toContain("stay while another listener's Discover week holds them");
        expect(tray.message).not.toContain("try once more");
        expect(tray.title).toBe("1 Discover album not deleted");
    });

    it("keeps 'try once more' for the albums clearing again can change, and lists the week's apart", async () => {
        await reportLidarrFailures(
            USER,
            [
                { artistName: "A", albumTitle: "Held", reason: "Another Discover week holds this album" },
                { artistName: "B", albumTitle: "Suggested", reason: "Another listener's Discover week suggests this album" },
                { artistName: "C", albumTitle: "Off", reason: "Lidarr is turned off" },
            ],
            { complete: true },
        );

        const message = (await trayOf()).message;
        expect(message).toBe(
            "These Discover albums were not deleted, so they stay as they are: C - Off: Lidarr is turned off. " +
                "Clear Discover again to try once more. " +
                "These stay while another listener's Discover week holds them: A - Held; B - Suggested.",
        );
    });
});
