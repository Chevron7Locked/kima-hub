/**
 * getBookmarks lists a person's bookmarks oldest first, a tie by song id, whatever order the rows are stored in or an
 * update moved them to. Real database, real router.
 */

import express from "express";
import request from "supertest";
import { prisma } from "../../../utils/db";
import { playbackRouter } from "../playback";

const MARK = "zz-sub-bmorder";
const USER = `${MARK}-user`;
const app = express()
    .use((req: any, _res, next) => {
        req.user = { id: USER, username: USER, role: "user" };
        next();
    })
    .use("/", playbackRouter);
const ask = (path: string, query: Record<string, string>) =>
    request(app).get(path).query({ u: USER, f: "json", ...query }).expect(200).then((r) => r.body["subsonic-response"]);
const listed = async () => (await ask("/getBookmarks.view", {})).bookmarks.bookmark.map((b: any) => b.entry.id);
const at = (day: number) => new Date(Date.UTC(2026, 0, day));

async function cleanup() {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.track.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.album.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { name: { startsWith: MARK } } });
}

const songs: string[] = [];

beforeAll(async () => {
    await cleanup();
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
    const artist = await prisma.artist.create({ data: { name: `${MARK} Artist`, identityKey: `${MARK}-artist`, libraryAlbumCount: 1 } });
    const album = await prisma.album.create({
        data: { rgMbid: `${MARK}-rg`, identityKey: `${MARK}-album`, primaryType: "Album", title: `${MARK} Album`, artistId: artist.id, location: "LIBRARY" },
    });
    for (const n of [1, 2, 3, 4]) {
        const t = await prisma.track.create({
            data: { id: `${MARK}-t${n}`, title: `${MARK} song ${n}`, albumId: album.id, trackNo: n, duration: 100, filePath: `/${MARK}/${n}.flac`, fileModified: new Date(), fileSize: 1 },
        });
        songs.push(t.id);
    }
});

afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
});

describe("getBookmarks order", () => {
    it("is oldest first, a tie by song id, and stays so after a bookmark is updated", async () => {
        const [t1, t2, t3, t4] = songs;
        // Stored in the opposite order to the one they must be listed in.
        for (const [trackId, day] of [[t1, 4], [t2, 3], [t3, 1], [t4, 1]] as const) {
            await prisma.subsonicBookmark.create({ data: { userId: USER, trackId, position: 1, created: at(day), changed: at(day) } });
        }
        expect(await listed()).toEqual([t3, t4, t2, t1]);

        await ask("/createBookmark.view", { id: t3, position: "50" });
        expect(await listed()).toEqual([t3, t4, t2, t1]);
    });
});
