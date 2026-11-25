/**
 * Deleting an artist deletes that artist's song files and tidies the folders they leave (the rule itself is tested at
 * `removeEmptiedFolders`), and refuses an artist behind a link out of the music folder. Real database and real files
 * in a temporary music root.
 */

jest.mock("../../../middleware/auth", () => {
    const signIn = (req: any, _res: any, next: any) => {
        req.user = { id: "adel_admin", role: "admin" };
        next();
    };
    return { requireAuth: signIn, requireAdmin: signIn, requireAuthOrToken: signIn };
});
jest.mock("../../../config", () => ({
    config: {
        music: { musicPath: require("path").join(require("os").tmpdir(), `kima-adel-music-${process.pid}`) },
        redisUrl: process.env.REDIS_URL,
    },
}));

import express from "express";
import request from "supertest";
import fs from "fs";
import path from "path";
import { prisma } from "../../../utils/db";
import { config } from "../../../config";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";
import artistsRoutes from "../artists";
import { mountAsServer } from "../../__tests__/helpers/serverMount";

const P = "adel";
const MUSIC = path.resolve(config.music.musicPath);
const app = () => mountAsServer(express().use(express.json()), "/", artistsRoutes, "/api/library");

let n = 0;
/** An artist, and one album holding a scanned song at each of `files` (paths relative to the music root). */
async function artistWith(name: string, files: string[]) {
    const id = `${P}_art_${++n}`;
    await prisma.artist.create({ data: { id, name, identityKey: `${P}_ik_${n}` } });
    const albumId = `${P}_alb_${n}`;
    await prisma.album.create({ data: { id: albumId, rgMbid: `${P}_rg_${n}`, artistId: id, title: `${name} album`, primaryType: "Album", location: "LIBRARY" } });
    for (const [i, file] of files.entries()) {
        await prisma.track.create({
            data: { id: `${P}_t_${n}_${i}`, albumId, title: `song ${i}`, trackNo: i + 1, duration: 200, filePath: file, fileModified: new Date(), fileSize: 10 },
        });
        put(file);
    }
    return id;
}

function put(file: string) {
    const full = path.join(MUSIC, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "x");
}
const exists = (p: string) => fs.existsSync(path.join(MUSIC, p));

async function cleanup() {
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
}

beforeEach(async () => {
    await cleanup();
    fs.rmSync(MUSIC, { recursive: true, force: true });
    fs.mkdirSync(MUSIC, { recursive: true });
});

afterAll(async () => {
    await cleanup();
    fs.rmSync(MUSIC, { recursive: true, force: true });
    await closeEngineConnections();
    await prisma.$disconnect();
});

const del = (id: string) => request(app()).delete(`/artists/${id}`).expect(200);

describe("deleting an artist", () => {
    it("removes the artist's own folder with what is left in it, and the parents it empties", async () => {
        const a = await artistWith("Band A", ["Band A/Album/01.flac", "Band A/Album/CD2/01.flac"]);
        put("Band A/Album/cover.jpg");
        put("Other/keep.flac");

        await del(a);

        expect(exists("Band A")).toBe(false);
        expect(exists("Other/keep.flac")).toBe(true);
        expect(fs.existsSync(MUSIC)).toBe(true);
    });

    it("never follows a linked folder out of the music folder", async () => {
        const outside = fs.mkdtempSync(path.join(require("os").tmpdir(), "kima-adel-outside-"));
        try {
            fs.mkdirSync(path.join(outside, "Album"));
            fs.writeFileSync(path.join(outside, "Album", "cover.jpg"), "x");
            fs.symlinkSync(outside, path.join(MUSIC, "Linked"));
            fs.writeFileSync(path.join(outside, "Album", "01.flac"), "x");
            const a = await artistWith("Band A", ["Linked/Album/01.flac"]);

            await request(app()).delete(`/artists/${a}`).expect(409);

            expect(fs.existsSync(path.join(outside, "Album", "cover.jpg"))).toBe(true);
            expect(fs.existsSync(path.join(outside, "Album", "01.flac"))).toBe(true);
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });
});
