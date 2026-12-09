/**
 * The links Subsonic replies hold (createShare and getShares share urls, the hls playlist's stream url) open at the
 * address the person reached Kima at, not the backend's own: behind the web app's rewrite, an https reverse proxy,
 * or neither, and never on a header from a sender `trust proxy` does not trust. Real Subsonic router, sign-in and
 * database. `hls.m3u8` is the name the Subsonic spec gives the playlist.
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

const P = "zz-link-address";
const PASSWORD = "correct horse battery staple";
const appTrusting = (trustProxy: boolean | number) => {
    const app = express();
    app.set("trust proxy", trustProxy);
    app.use("/rest", subsonicRouter);
    return app;
};

const THROUGH_WEB_APP = { Host: "127.0.0.1:3006", "X-Forwarded-Host": "127.0.0.1:3030" };
const SCENARIOS = [
    { what: "direct to the backend", headers: { Host: "kima:3006" }, base: "http://kima:3006", trust: 1 },
    {
        what: "through the web app with no outer proxy",
        headers: { ...THROUGH_WEB_APP, "X-Kima-Host": "192.168.1.20:3030", "X-Kima-Proto": "http" },
        base: "http://192.168.1.20:3030",
        trust: 1,
    },
    {
        what: "through the web app behind an https reverse proxy",
        headers: { ...THROUGH_WEB_APP, "X-Forwarded-Proto": "https", "X-Kima-Host": "music.example.com", "X-Kima-Proto": "https" },
        base: "https://music.example.com",
        trust: 1,
    },
    {
        what: "from a sender it does not trust",
        headers: { ...THROUGH_WEB_APP, "X-Forwarded-Proto": "https", "X-Kima-Host": "evil.example", "X-Kima-Proto": "https" },
        base: "http://127.0.0.1:3006",
        trust: false,
    },
];

let credentials: { u: string; p: string; f: string };

beforeAll(async () => {
    const user = await prisma.user.create({ data: { id: `${P}-user`, username: `${P}-user`, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
    credentials = { u: user.username, p: PASSWORD, f: "json" };
    await prisma.artist.create({ data: { id: `${P}-ar`, name: P, normalizedName: P, identityKey: `${P}-ik` } });
    await prisma.album.create({
        data: { id: `${P}-al`, rgMbid: `${P}-rg`, artistId: `${P}-ar`, identityKey: `${P}-ak`, title: P, primaryType: "Album", location: "LIBRARY" },
    });
    await prisma.track.create({
        data: { id: `${P}-tr`, albumId: `${P}-al`, title: P, trackNo: 1, duration: 100, filePath: `${P}.flac`, fileModified: new Date(), fileSize: 1 },
    });
});

afterAll(async () => {
    await prisma.shareLink.deleteMany({ where: { createdBy: `${P}-user` } });
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.user.deleteMany({ where: { id: `${P}-user` } });
    await prisma.$disconnect();
});

describe.each(SCENARIOS)("a link asked for $what", ({ headers, base, trust }) => {
    const get = (path: string, query: Record<string, string> = {}) =>
        request(appTrusting(trust)).get(path).set(headers).query({ ...credentials, ...query });

    it("createShare answers its share url at the address reached", async () => {
        const res = await get("/rest/createShare.view", { id: `${P}-tr` });
        const share = res.body["subsonic-response"].shares.share[0];
        expect(share["url"]).toBe(`${base}/share/${share["id"]}`);
    });

    it("getShares answers each share url at the address reached", async () => {
        await get("/rest/createShare.view", { id: `${P}-tr` });
        const res = await get("/rest/getShares.view");
        const urls = res.body["subsonic-response"].shares.share.map((s: Record<string, string>) => s["url"]);
        expect(urls.length).toBeGreaterThan(0);
        for (const url of urls) expect(url).toMatch(new RegExp(`^${base.replace(/[.]/g, "\\.")}/share/`));
    });

    it.each(["/rest/hls.view", "/rest/hls.m3u8"])("%s names its stream url at the address reached", async (path) => {
        const res = await get(path, { id: `${P}-tr` });
        expect(res.status).toBe(200);
        expect(res.text).toContain(`\n${base}/rest/stream.view?id=${P}-tr`);
    });
});
