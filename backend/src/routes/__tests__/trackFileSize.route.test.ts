/**
 * A song file over 2 GiB is stored, and every reply that carries its size gives the whole size as a plain number:
 * Subsonic getSong, getAlbum and search3, and the web album page. Real routers and the suite database.
 */
import express from "express";
import request from "supertest";
import { prisma } from "../../utils/db";
import { libraryRouter } from "../subsonic/library";
import { searchRouter } from "../subsonic/search";
import albumsRouter from "../library/albums";

const P = "zz-bigsize";
const SIZE = 3 * 1024 ** 3;

const app = express()
    .use((req: any, _res, next) => { req.user = { id: `${P}-user`, username: `${P}-user`, role: "user" }; next(); })
    .use("/", libraryRouter, searchRouter)
    .use("/api/library", albumsRouter);

const ask = (view: string, query: Record<string, string>) =>
    request(app).get(`/${view}.view`).query({ f: "json", ...query }).expect(200).then((r) => r.body["subsonic-response"]);

async function clean() {
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
}

beforeAll(async () => {
    await clean();
    await prisma.artist.create({ data: { id: `${P}-ar`, name: `${P} Artist`, identityKey: `${P}-ar` } });
    await prisma.album.create({
        data: { id: `${P}-al`, artistId: `${P}-ar`, rgMbid: `${P}-rg`, primaryType: "Album", title: `${P} Album`, location: "LIBRARY" },
    });
    await prisma.track.create({
        data: {
            id: `${P}-t`, albumId: `${P}-al`, title: "Quarnveld long take", trackNo: 1, duration: 7200,
            filePath: `/${P}/long.wav`, fileModified: new Date(), fileSize: SIZE,
        },
    });
});

afterAll(clean);

it("stores the whole size, and writes it as a plain number wherever a row goes into JSON", async () => {
    const album = await prisma.album.findUniqueOrThrow({ where: { id: `${P}-al` }, include: { tracks: true } });
    expect(album.tracks[0].fileSize).toBe(BigInt(SIZE));
    expect(JSON.parse(JSON.stringify(album)).tracks[0].fileSize).toBe(SIZE);
});

it("gives Subsonic getSong, getAlbum and search3 the whole size", async () => {
    expect((await ask("getSong", { id: `${P}-t` })).song.size).toBe(SIZE);
    expect((await ask("getAlbum", { id: `${P}-al` })).album.song[0].size).toBe(SIZE);
    const found = await ask("search3", { query: "Quarnveld", songCount: "5", albumCount: "0", artistCount: "0" });
    expect([found.searchResult3.song].flat()[0].size).toBe(SIZE);
});

it("gives the web album page the whole size", async () => {
    const res = await request(app).get(`/api/library/albums/${P}-al`).expect(200);
    expect(res.body.tracks[0].fileSize).toBe(SIZE);
});
