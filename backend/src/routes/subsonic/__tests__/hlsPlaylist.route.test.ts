/**
 * The hls playlist (`hls.view`, `hls.m3u8`) names one playable song and is valid m3u8 (RFC 8216). A song that is not
 * playable, or no song, is Subsonic error 70. Real Subsonic router, sign-in and database.
 */
import express from "express";
import request from "supertest";
import bcrypt from "bcrypt";
import { prisma } from "../../../utils/db";

// BullMQ hangs on the shared ioredis mock, so the queues the router imports are mocked.
jest.mock("../../../workers/queues", () => ({
    scanQueue: {
        add: jest.fn().mockResolvedValue(undefined),
        getJobCounts: jest.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0 }),
    },
}));

import { subsonicRouter } from "../index";

jest.setTimeout(30_000);

const P = "zz-hls-playlist";
const PASSWORD = "correct horse battery staple";
const app = express();
app.use("/rest", subsonicRouter);

// The mime strings are the codec names the library scan stores.
const MP3: [string, string] = ["mp3", "MPEG 1 Layer 3"];
const song = (suffix: string) => `${P}-${suffix}`;
const SONGS: Record<string, { title: string; displayTitle?: string; duration: number; album?: string; corrupt?: boolean; missing?: boolean; file?: [string, string] }> = {
    plain: { title: "Plain Song", duration: 247.4 as number },
    edited: { title: "Raw", displayTitle: "Shown\r\n#EXT-X-ENDLIST\nTitle", duration: 61 },
    unmeasured: { title: "Unmeasured", duration: 0 },
    corrupt: { title: "Corrupt", duration: 10, corrupt: true },
    gone: { title: "Gone", duration: 10, missing: true },
    discover: { title: "Discover", duration: 10, album: "discover" },
    flac: { title: "Flac", duration: 30, file: ["flac", "FLAC"] },
    m4a: { title: "M4a", duration: 30, file: ["m4a", "MPEG-4/AAC"] },
    aac: { title: "Aac", duration: 30, file: ["aac", "AAC"] },
};

let credentials: { u: string; p: string };

beforeAll(async () => {
    const user = await prisma.user.create({ data: { id: `${P}-user`, username: `${P}-user`, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
    credentials = { u: user.username, p: PASSWORD };
    await prisma.artist.create({ data: { id: `${P}-ar`, name: "Raw Artist", displayName: "Shown\nArtist", normalizedName: P, identityKey: `${P}-ik` } });
    for (const [key, location] of [["lib", "LIBRARY"], ["discover", "DISCOVER"]] as const) {
        await prisma.album.create({
            data: { id: `${P}-al-${key}`, rgMbid: `${P}-rg-${key}`, artistId: `${P}-ar`, identityKey: `${P}-ak-${key}`, title: P, primaryType: "Album", location },
        });
    }
    for (const [key, s] of Object.entries(SONGS)) {
        await prisma.track.create({
            data: {
                id: song(key),
                albumId: `${P}-al-${s.album ?? "lib"}`,
                title: s.title,
                displayTitle: s.displayTitle,
                trackNo: 1,
                duration: Math.round(s.duration),
                filePath: `${song(key)}.${(s.file ?? MP3)[0]}`,
                mime: (s.file ?? MP3)[1],
                fileModified: new Date(),
                fileSize: 1,
                corrupt: !!s.corrupt,
                missingSince: s.missing ? new Date() : null,
            },
        });
    }
});

afterAll(async () => {
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.user.deleteMany({ where: { id: `${P}-user` } });
    await prisma.$disconnect();
});

const hls = (path: string, query: Record<string, string>) =>
    request(app).get(path).set("Host", "kima:3006").query({ ...credentials, ...query });
const lines = (text: string) => text.split("\n");

describe.each(["/rest/hls.view", "/rest/hls.m3u8"])("%s", (path) => {
    it("is a valid VOD playlist of the one song, in the order RFC 8216 asks", async () => {
        const res = await hls(path, { id: song("plain") });
        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toMatch(/application\/vnd\.apple\.mpegurl/);
        const streamUrl = `http://kima:3006/rest/stream.view?id=${song("plain")}&u=${credentials.u}&p=${PASSWORD.replace(/ /g, "+")}`;
        expect(lines(res.text)).toEqual([
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-TARGETDURATION:247",
            "#EXT-X-PLAYLIST-TYPE:VOD",
            "#EXTINF:247,Shown Artist - Plain Song",
            streamUrl,
            "#EXT-X-ENDLIST",
            "",
        ]);
    });

    it("streams an MP3 as it is, and asks for the MP3 transcode of any other format, which a playlist cannot carry", async () => {
        const urlOf = async (key: string) => lines((await hls(path, { id: song(key), bitRate: "192" })).text)[5];
        expect(await urlOf("plain")).not.toContain("format=");
        for (const key of ["flac", "m4a", "aac"]) {
            const params = new URL(await urlOf(key)).searchParams;
            expect(params.get("format")).toBe("mp3");
            expect(params.get("maxBitRate")).toBe("192");
            expect(params.get("id")).toBe(song(key));
        }
    });

    it("keeps the bitRate cap on the stream url, the first of a list, without its size", async () => {
        const res = await hls(path, { id: song("plain"), bitRate: "128@480x360" });
        expect(lines(res.text)[5]).toContain("maxBitRate=128");
        expect(lines(res.text)[5]).not.toContain("480");
    });

    it("keeps a line break in a client's own params encoded, so the stream url stays one line", async () => {
        const res = await hls(path, { id: song("plain"), c: "x\n#EXT-X-ENDLIST", bitRate: "128\n#x" });
        const body = lines(res.text);
        expect(body).toHaveLength(8);
        expect(body[5]).toContain("c=x%0A%23EXT-X-ENDLIST");
        expect(body[5]).toContain("maxBitRate=128%0A%23x");
    });

    it("is not kept by a cache, since its stream url carries the sign-in params", async () => {
        const res = await hls(path, { id: song("plain") });
        expect(res.headers["cache-control"]).toBe("no-store");
    });

    it("strips line breaks from the title and artist so nothing in them starts a playlist line", async () => {
        const res = await hls(path, { id: song("edited") });
        const body = lines(res.text);
        expect(body.filter((l) => l.startsWith("#EXT-X-ENDLIST"))).toHaveLength(1);
        expect(body[4]).toBe("#EXTINF:61,Shown Artist - Shown #EXT-X-ENDLIST Title");
    });

    it("says one second for a song whose length was never read, the shortest length a playlist can carry", async () => {
        const res = await hls(path, { id: song("unmeasured") });
        const body = lines(res.text);
        expect(body[2]).toBe("#EXT-X-TARGETDURATION:1");
        expect(body[4]).toMatch(/^#EXTINF:1,/);
    });

    it.each([
        ["an id no song has", `${P}-nobody`],
        ["an id with a line break in it", `${song("plain")}\n#EXT-X-ENDLIST`],
        ["a song whose file is missing", song("gone")],
        ["a corrupt song", song("corrupt")],
        ["a Discover song", song("discover")],
    ])("answers error 70 for %s", async (_what, id) => {
        const res = await hls(path, { id, f: "json" });
        const reply = res.body["subsonic-response"];
        expect(reply.status).toBe("failed");
        expect(reply.error).toMatchObject({ code: 70, message: "Song not found" });
    });

    it("answers error 10 when no id is given", async () => {
        const res = await hls(path, { f: "json" });
        expect(res.body["subsonic-response"].error.code).toBe(10);
    });
});
