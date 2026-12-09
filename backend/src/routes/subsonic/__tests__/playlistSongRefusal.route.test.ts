/**
 * A Subsonic playlist change that names a song that is not playable is refused whole, as 70 "Song not found", and
 * writes nothing. That holds when the song goes between the check and the write too: the write is read again once,
 * sees the song gone, and refuses, instead of answering a generic error. Real database, real router.
 */

import express from "express";
import request from "supertest";
import { prisma } from "../../../utils/db";
import { playlistRouter } from "../playlists";

const MARK = "zz-sub-plrefusal";
const USER = `${MARK}-user`;
const app = express()
    .use((req: any, _res, next) => {
        req.user = { id: USER, username: USER, role: "user" };
        next();
    })
    .use("/", playlistRouter);
const ask = (path: string, query: Record<string, string | string[]>) =>
    request(app).get(path).query({ u: USER, f: "json", ...query }).then((r) => r.body["subsonic-response"]);
const refused = { status: "failed", error: { code: 70, message: "Song not found" } };

let album: string;
let n = 0;

async function cleanup() {
    await prisma.playlist.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.track.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.album.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { name: { startsWith: MARK } } });
}

async function song(extra: Record<string, unknown> = {}) {
    n += 1;
    const t = await prisma.track.create({
        data: { title: `${MARK} song ${n}`, albumId: album, trackNo: n, duration: 100, filePath: `/${MARK}/${n}.flac`, fileModified: new Date(), fileSize: 1, ...extra },
    });
    return t.id;
}
const playlistWith = async (...trackIds: string[]) => {
    const p = await prisma.playlist.create({
        data: { userId: USER, name: `${MARK} list ${++n}`, items: { create: trackIds.map((trackId, i) => ({ trackId, sort: i, rank: `a${i}` })) } },
    });
    return p.id;
};
const entriesOf = async (playlistId: string) =>
    (await prisma.playlistItem.findMany({ where: { playlistId }, orderBy: { rank: "asc" } })).map((i) => i.trackId);
const playlistCount = () => prisma.playlist.count({ where: { userId: USER } });

/** Deletes a song just before the next call of `target[method]` runs for real, as the library reconcile could. */
function deleteBefore(target: any, method: string, trackId: string) {
    const real = target[method].bind(target);
    return jest.spyOn(target, method).mockImplementationOnce((async (...args: unknown[]) => {
        await prisma.track.deleteMany({ where: { id: trackId } });
        return real(...args);
    }) as never);
}

beforeAll(async () => {
    await cleanup();
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
    const artist = await prisma.artist.create({ data: { name: `${MARK} Artist`, identityKey: `${MARK}-artist`, libraryAlbumCount: 1 } });
    album = (
        await prisma.album.create({
            data: { rgMbid: `${MARK}-rg`, identityKey: `${MARK}-album`, primaryType: "Album", title: `${MARK} Album`, artistId: artist.id, location: "LIBRARY" },
        })
    ).id;
});

afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
});

describe("a playlist change naming a song that is not playable", () => {
    it("createPlaylist by name refuses a missing song and makes no playlist", async () => {
        const gone = await song({ missingSince: new Date() });
        const before = await playlistCount();
        expect(await ask("/createPlaylist.view", { name: `${MARK} new`, songId: [await song(), gone] })).toMatchObject(refused);
        expect(await playlistCount()).toBe(before);
    });

    it("createPlaylist answers the song before it looks for the playlist", async () => {
        const bad = await song({ corrupt: true });
        expect(await ask("/createPlaylist.view", { playlistId: "no-such-playlist", songId: [bad] })).toMatchObject(refused);
    });

    it("createPlaylist replacing a playlist refuses a corrupt song and leaves the playlist as it was", async () => {
        const keep = await song();
        const id = await playlistWith(keep);
        expect(await ask("/createPlaylist.view", { playlistId: id, songId: [await song({ corrupt: true })] })).toMatchObject(refused);
        expect(await entriesOf(id)).toEqual([keep]);
    });

    it("updatePlaylist refuses a missing song to add, whole, and adds none", async () => {
        const keep = await song();
        const id = await playlistWith(keep);
        const reply = await ask("/updatePlaylist.view", { playlistId: id, songIdToAdd: [await song(), await song({ missingSince: new Date() })] });
        expect(reply).toMatchObject(refused);
        expect(await entriesOf(id)).toEqual([keep]);
    });
});

describe("a song deleted between the check and the write", () => {
    it("createPlaylist by name answers 70 and makes no playlist", async () => {
        const vanishing = await song();
        const before = await playlistCount();
        const spy = deleteBefore(prisma.playlist, "create", vanishing);
        try {
            expect(await ask("/createPlaylist.view", { name: `${MARK} race`, songId: [await song(), vanishing] })).toMatchObject(refused);
            expect(await playlistCount()).toBe(before);
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
    });

    it("createPlaylist replacing a playlist answers 70 and keeps its songs", async () => {
        const keep = await song();
        const id = await playlistWith(keep);
        const vanishing = await song();
        const spy = deleteBefore(prisma, "$transaction", vanishing);
        try {
            expect(await ask("/createPlaylist.view", { playlistId: id, songId: [vanishing] })).toMatchObject(refused);
            expect(await entriesOf(id)).toEqual([keep]);
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
    });

    it("updatePlaylist answers 70 and adds none of the songs", async () => {
        const keep = await song();
        const id = await playlistWith(keep);
        const other = await song();
        const vanishing = await song();
        const spy = deleteBefore(prisma, "$transaction", vanishing);
        try {
            expect(await ask("/updatePlaylist.view", { playlistId: id, songIdToAdd: [other, vanishing] })).toMatchObject(refused);
            expect(await entriesOf(id)).toEqual([keep]);
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
    });
});
