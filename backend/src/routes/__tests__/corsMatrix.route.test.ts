/**
 * CORS as a browser meets it, for every way Kima is reached: a domain behind a reverse proxy, Tailscale (MagicDNS
 * name and 100.x address), localhost and a LAN address, with `ALLOWED_ORIGINS` unset and set. The server is assembled
 * as index.ts does (the CORS policy first, then every router, then the error handler) over the real database, and
 * each route family that once answered CORS itself is asked for a preflight and for the real request, with the
 * credentials and Range the client sends.
 */

const PARENT = require("path").join(require("os").tmpdir(), `kima-cors-${process.pid}`);
jest.mock("../../config", () => ({
    ...jest.requireActual("../../config"),
    config: {
        ...jest.requireActual("../../config").config,
        music: {
            ...jest.requireActual("../../config").config.music,
            musicPath: require("path").join(PARENT, "music"),
            transcodeCachePath: require("path").join(PARENT, "transcodes"),
        },
    },
}));
jest.mock("../../services/podcastDownload", () => ({
    getCachedFilePath: jest.fn(),
    downloadInBackground: jest.fn(),
    isDownloading: jest.fn().mockReturnValue(false),
}));

import express from "express";
import fs from "fs";
import path from "path";
import request from "supertest";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import { generateToken } from "../../middleware/auth";
import { corsPolicy } from "../../middleware/cors";
import { errorHandler } from "../../middleware/errorHandler";
import { jsonBodyParser } from "../../middleware/jsonBody";
import { createApiKey } from "../../services/users/apiKeyStore";
import * as podcastDownload from "../../services/podcastDownload";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { mountApi } from "../mounts";

const P = "zz-cors";
const USER = `${P}-user`;
const MUSIC = config.music.musicPath;
const COVERS = path.join(PARENT, "covers");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const SONG_BYTES = 4096;
const CACHED_EPISODE = path.join(PARENT, "episode.mp3");

const app = express();
app.set("trust proxy", 1);
app.use(corsPolicy);
app.use(jsonBodyParser);
mountApi(app, { health: (_req, res) => void res.json({ status: "ok" }), publicVibe: false });
app.use(errorHandler);

const ORIGINS = {
    "a domain behind a reverse proxy": "https://music.example.com",
    "a Tailscale name": "http://kima.tail1234.ts.net:3030",
    "a Tailscale address": "http://100.64.1.2:3030",
    localhost: "http://localhost:3030",
    "a LAN address": "http://192.168.1.20:3030",
} as const;

/** The list `ALLOWED_ORIGINS` is set to: everything but the LAN address, which is the origin it refuses. */
const LISTED = Object.values(ORIGINS).filter((o) => o !== ORIGINS["a LAN address"]);
const UNLISTED = ORIGINS["a LAN address"];

type Setting = { name: string; list: string[]; refuses: (origin: string) => boolean };
const SETTINGS: Setting[] = [
    { name: "ALLOWED_ORIGINS unset", list: [], refuses: () => false },
    { name: "ALLOWED_ORIGINS set", list: LISTED, refuses: (o) => o === UNLISTED },
];

let token = "";
let apiKey = "";
const signedIn = () => ({ Authorization: `Bearer ${token}` });

interface Family {
    name: string;
    path: () => string;
    headers: () => Record<string, string>;
    /** The Access-Control-Allow-Origin a listed origin is answered with; a Subsonic cover answers `*`. */
    answersOrigin: (origin: string) => string;
    /** What an origin that is refused is answered with: nothing, but a Subsonic cover is `*` to any page. */
    refusedOrigin: string | undefined;
    status: 200 | 206;
}
const reflected = (origin: string) => origin;
const FAMILIES: Family[] = [
    {
        name: "a plain API route",
        path: () => "/api/health",
        headers: () => ({}),
        answersOrigin: reflected,
        refusedOrigin: undefined,
        status: 200,
    },
    {
        name: "an audiobook cover",
        path: () => `/api/audiobooks/${P}-book/cover`,
        headers: () => ({}),
        answersOrigin: reflected,
        refusedOrigin: undefined,
        status: 200,
    },
    {
        name: "a podcast episode stream",
        path: () => `/api/podcasts/${P}-show/episodes/${P}-ep/stream`,
        headers: () => ({ ...signedIn(), Range: "bytes=0-9" }),
        answersOrigin: reflected,
        refusedOrigin: undefined,
        status: 206,
    },
    {
        name: "library cover art",
        path: () => `/api/library/cover-art?url=${encodeURIComponent(`native:albums/${P}-al.jpg`)}`,
        headers: signedIn,
        answersOrigin: reflected,
        refusedOrigin: undefined,
        status: 200,
    },
    {
        name: "a Subsonic cover",
        path: () => `/rest/getCoverArt.view?id=${P}-al&u=${USER}&apiKey=${apiKey}&v=1.16.1&c=cors`,
        headers: () => ({}),
        answersOrigin: () => "*",
        refusedOrigin: "*",
        status: 200,
    },
    {
        name: "an audio stream",
        path: () => `/api/library/tracks/${P}-song/stream?quality=original`,
        headers: () => ({ ...signedIn(), Range: "bytes=0-9" }),
        answersOrigin: reflected,
        refusedOrigin: undefined,
        status: 206,
    },
];

beforeAll(async () => {
    fs.mkdirSync(path.join(MUSIC, "Artist", "Album"), { recursive: true });
    fs.mkdirSync(path.join(MUSIC, "cover-cache", "audiobooks"), { recursive: true });
    fs.mkdirSync(path.join(COVERS, "albums"), { recursive: true });
    fs.writeFileSync(path.join(MUSIC, "Artist", "Album", "song.mp3"), Buffer.alloc(SONG_BYTES, 0xaa));
    fs.writeFileSync(path.join(MUSIC, "cover-cache", "audiobooks", `${P}-book.jpg`), JPEG);
    fs.writeFileSync(path.join(COVERS, "albums", `${P}-al.jpg`), JPEG);
    fs.writeFileSync(CACHED_EPISODE, Buffer.alloc(SONG_BYTES, 0xbb));
    (podcastDownload.getCachedFilePath as jest.Mock).mockResolvedValue(CACHED_EPISODE);

    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
    token = generateToken({ id: USER, username: USER, role: "user", tokenVersion: 0 });
    apiKey = (await createApiKey(USER, P)).key;
    await prisma.audiobook.create({ data: { id: `${P}-book`, title: "Book", audioUrl: "https://abs.invalid/book" } });
    await prisma.podcast.create({ data: { id: `${P}-show`, feedUrl: "https://f.invalid/cors", title: "Show" } });
    await prisma.podcastEpisode.create({
        data: {
            id: `${P}-ep`,
            podcastId: `${P}-show`,
            guid: "g",
            title: "Episode",
            audioUrl: "https://a.invalid/ep.mp3",
            publishedAt: new Date(Date.UTC(2026, 9, 1)),
            mimeType: "audio/mpeg",
        },
    });
    await prisma.artist.create({ data: { id: `${P}-ar`, name: P, normalizedName: P, identityKey: `${P}-ik` } });
    await prisma.album.create({
        data: {
            id: `${P}-al`,
            rgMbid: `${P}-rg`,
            artistId: `${P}-ar`,
            identityKey: `${P}-al`,
            title: P,
            primaryType: "Album",
            location: "LIBRARY",
            coverUrl: `native:albums/${P}-al.jpg`,
        },
    });
    await prisma.track.create({
        data: {
            id: `${P}-song`,
            albumId: `${P}-al`,
            title: P,
            trackNo: 1,
            duration: 100,
            filePath: "Artist/Album/song.mp3",
            fileModified: new Date(),
            fileSize: SONG_BYTES,
        },
    });
});

afterAll(async () => {
    fs.rmSync(PARENT, { recursive: true, force: true });
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.podcast.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.audiobook.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.apiKey.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

const originalAllowed = config.allowedOrigins;
afterEach(() => {
    (config as { allowedOrigins: unknown }).allowedOrigins = originalAllowed;
});
const use = (setting: Setting) => allow(setting.list);
function allow(list: string[]) {
    (config as { allowedOrigins: unknown }).allowedOrigins = list;
}

describe.each(SETTINGS)("with $name", (setting) => {
    beforeEach(() => use(setting));

    describe.each(FAMILIES)("$name", (family) => {
        it.each(Object.entries(ORIGINS))("answers a request from %s as a browser reads it", async (_what, origin) => {
            const res = await request(app).get(family.path()).set(family.headers()).set("Origin", origin);

            if (setting.refuses(origin)) {
                // The server answers as usual; the browser blocks the page from reading it.
                expect(res.status).toBe(family.status);
                expect(res.headers["access-control-allow-origin"]).toBe(family.refusedOrigin);
                expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
                expect(res.headers.vary).toMatch(/Origin/i);
                return;
            }
            expect(res.status).toBe(family.status);
            expect(res.headers["access-control-allow-origin"]).toBe(family.answersOrigin(origin));
            // `*` is never sent with credentials: a browser rejects the pair.
            expect(res.headers["access-control-allow-credentials"]).toBe(family.answersOrigin(origin) === "*" ? undefined : "true");
            // Another page's request for the same address must not be served this answer from a cache.
            expect(res.headers.vary).toMatch(/Origin/i);
        });

        it.each(Object.entries(ORIGINS))("answers a preflight from %s", async (_what, origin) => {
            const res = await request(app)
                .options(family.path())
                .set("Origin", origin)
                .set("Access-Control-Request-Method", "GET")
                .set("Access-Control-Request-Headers", "authorization,range");

            if (setting.refuses(origin)) {
                expect(res.status).toBe(204);
                expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
                return;
            }
            expect(res.status).toBe(204);
            expect(res.headers["access-control-allow-origin"]).toBe(origin);
            expect(res.headers["access-control-allow-credentials"]).toBe("true");
            expect(res.headers["access-control-allow-methods"]).toContain("GET");
            expect(res.headers["access-control-allow-headers"]).toBe("authorization,range");
        });

        it("serves a request with no Origin, which is not cross-origin", async () => {
            const res = await request(app).get(family.path()).set(family.headers());
            expect(res.status).toBe(family.status);
            expect(res.headers["access-control-allow-origin"]).toBe(family.name === "a Subsonic cover" ? "*" : undefined);
        });
    });
});

const SAME_ORIGIN = [
    { what: "a LAN address", origin: "http://192.168.1.20:3030", headers: { Host: "192.168.1.20:3030" } },
    { what: "a Tailscale name", origin: "http://kima.tail1234.ts.net:3030", headers: { Host: "kima.tail1234.ts.net:3030" } },
    {
        what: "a domain behind a reverse proxy",
        origin: "https://music.example.com",
        headers: { Host: "kima:3030", "X-Forwarded-Host": "music.example.com", "X-Forwarded-Proto": "https" },
    },
    {
        what: "a domain behind a reverse proxy and the web app's own proxy",
        origin: "https://music.example.com",
        headers: { Host: "127.0.0.1:3006", "X-Forwarded-Host": "127.0.0.1:3030", "X-Kima-Host": "music.example.com" },
    },
];

describe("a page served from Kima's own address", () => {
    beforeEach(() => allow(["http://localhost:3000"]));

    it.each(SAME_ORIGIN)("is answered when it is $what, though ALLOWED_ORIGINS names other origins", async (row) => {
        const res = await request(app).post("/api/auth/login").send({}).set(row.headers).set("Origin", row.origin);
        expect(res.status).not.toBe(500);
        expect(res.headers["access-control-allow-origin"]).toBe(row.origin);
        expect(res.headers["access-control-allow-credentials"]).toBe("true");
    });

    it("takes the host the web app carried, not the one it rewrote X-Forwarded-Host to", async () => {
        const res = await request(app)
            .post("/api/auth/login")
            .send({})
            .set({ Host: "127.0.0.1:3006", "X-Forwarded-Host": "music.example.com", "X-Kima-Host": "192.168.1.20:3030" })
            .set("Origin", "https://music.example.com");
        expect(res.status).toBe(403);
    });

    it("is not trusted for a page whose host only matches in name", async () => {
        const res = await request(app)
            .get("/api/health")
            .set({ Host: "192.168.1.20:3030" })
            .set("Origin", "http://192.168.1.20:4040");
        expect(res.status).toBe(200);
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });

    it("does not run a state-changing request from an origin that is neither listed nor its own", async () => {
        const res = await request(app)
            .post("/api/auth/login")
            .send({})
            .set({ Host: "192.168.1.20:3030" })
            .set("Origin", "http://192.168.1.20:4040");
        expect(res.status).toBe(403);
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });

    it("runs a state-changing request from any origin when ALLOWED_ORIGINS is unset", async () => {
        allow([]);
        const res = await request(app).post("/api/auth/login").send({}).set("Origin", "http://192.168.1.20:4040");
        expect(res.status).not.toBe(403);
        expect(res.headers["access-control-allow-origin"]).toBe("http://192.168.1.20:4040");
    });

    it("answers a preflight from an unlisted origin with no CORS headers", async () => {
        const res = await request(app)
            .options("/api/health")
            .set({ Host: "192.168.1.20:3030" })
            .set("Origin", "http://192.168.1.20:4040")
            .set("Access-Control-Request-Method", "GET");
        expect(res.status).toBe(204);
        expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
    });
});
