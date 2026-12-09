/**
 * POST /podcasts/subscribe finds a stored show by either of its keys (Apple can give a show a new feed address),
 * follows once however often it is asked, and survives two follows of a new show at once. Real router and
 * database and the real address check; a local server plays the feed under a public name.
 */
jest.mock("../../middleware/auth", () => require("./helpers/podcastRoute").podcastAuthMock("u_podsub"));

import http from "http";
import type { AddressInfo } from "net";
import express from "express";
import request from "supertest";
import podcastRoutes from "../podcasts";
import { prisma } from "../../utils/db";
import { redisClient, waitForRedisReady } from "../../utils/redis";
import { publicUrl, routePublicHost } from "../../__tests__/helpers/publicHost";
import { setEnv } from "../../__tests__/helpers/env";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";

const USER = "u_podsub";
const STORED = "pod_sub_stored";
const app = express();
app.use(express.json());
mountAsServer(app, "/podcasts", podcastRoutes, "/api/podcasts");

let feedHost: http.Server;
let feedBase = "";
const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>Race Show</title><description>d</description>
<item><title>Ep 1</title><guid>race-1</guid><pubDate>Mon, 13 Oct 2026 10:00:00 GMT</pubDate>
<enclosure url="https://cdn.example.invalid/1.mp3" length="1000" type="audio/mpeg"/></item></channel></rss>`;

const ITEM = (guid: string) => `<item><title>${guid}</title><guid>${guid}</guid><pubDate>Mon, 13 Oct 2026 10:00:00 GMT</pubDate>
<enclosure url="https://cdn.example.invalid/${guid}.mp3" length="1000" type="audio/mpeg"/></item>`;
const DUPLICATE_FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>Dup Show</title><description>d</description>
${ITEM("d-1")}${ITEM("d-1")}${ITEM("d-2")}</channel></rss>`;

const cleanup = async () => {
    await prisma.podcast.deleteMany({ where: { OR: [{ id: STORED }, { feedUrl: { startsWith: feedBase || "http://public.test" } }] } });
};

let restoreEnv = () => {};

beforeAll(async () => {
    feedHost = http.createServer((req, res) => {
        // The same local server plays Apple: show 555 is the feed at /real.xml.
        if ((req.url ?? "").startsWith("/lookup")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ resultCount: 1, results: [{ kind: "podcast", collectionId: 555, feedUrl: `${feedBase}/real.xml`, genreIds: ["1495"] }] }));
        }
        if (req.url === "/down.xml") {
            res.writeHead(503);
            return res.end("maintenance");
        }
        if (req.url === "/gone.xml") {
            res.writeHead(404);
            return res.end("not here");
        }
        if (req.url === "/dup.xml") {
            res.writeHead(200, { "Content-Type": "application/rss+xml" });
            return res.end(DUPLICATE_FEED);
        }
        if (req.url === "/page.xml") {
            res.writeHead(200, { "Content-Type": "text/html" });
            return res.end("<html><body>a web page, not a feed</body></html>");
        }
        res.writeHead(200, { "Content-Type": "application/rss+xml" });
        res.end(FEED);
    });
    await new Promise<void>((ok) => feedHost.listen(0, "127.0.0.1", () => ok()));
    routePublicHost();
    feedBase = publicUrl((feedHost.address() as AddressInfo).port);
    restoreEnv = setEnv({ ITUNES_BASE_URL: feedBase });
    await waitForRedisReady();
    await prisma.user.upsert({ where: { id: USER }, create: { id: USER, username: USER, passwordHash: "x" }, update: {} });
});

beforeEach(async () => {
    await cleanup();
    const keys = await redisClient.keys("podcasts:*");
    if (keys.length) await redisClient.del(...keys);
    await prisma.podcast.create({
        data: { id: STORED, feedUrl: "https://old-host.example.invalid/feed", title: "Stored Show", itunesId: "1450241676" },
    });
});

afterAll(async () => {
    jest.restoreAllMocks();
    restoreEnv();
    await cleanup();
    await prisma.user.deleteMany({ where: { id: USER } });
    await new Promise<void>((ok) => feedHost.close(() => ok()));
});

it("follows a stored show found by its Apple id, though its feed address has changed", async () => {
    const res = await request(app).post("/podcasts/subscribe").send({ itunesId: 1450241676, feedUrl: "https://new-host.example.invalid/feed" });
    expect(res.status).toBe(200);
    expect(res.body.podcast.id).toBe(STORED);
    expect(await prisma.podcast.count({ where: { itunesId: "1450241676" } })).toBe(1);
    expect(await prisma.podcastSubscription.count({ where: { userId: USER, podcastId: STORED } })).toBe(1);
});

it("follows once however often it is asked", async () => {
    const first = await request(app).post("/podcasts/subscribe").send({ itunesId: "1450241676" });
    const again = await request(app).post("/podcasts/subscribe").send({ itunesId: "1450241676" });
    expect([first.body.message, again.body.message]).toEqual(["Subscribed successfully", "Already subscribed"]);
    expect(await prisma.podcastSubscription.count({ where: { userId: USER, podcastId: STORED } })).toBe(1);
});

it("survives two follows of a new show at once: one show stored, both answered", async () => {
    const feedUrl = `${feedBase}/race.xml`;
    const [a, b] = await Promise.all([
        request(app).post("/podcasts/subscribe").send({ feedUrl }),
        request(app).post("/podcasts/subscribe").send({ feedUrl }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.podcast.id).toBe(b.body.podcast.id);
    expect(await prisma.podcast.count({ where: { feedUrl } })).toBe(1);
    expect(await prisma.podcastSubscription.count({ where: { userId: USER, podcastId: a.body.podcast.id } })).toBe(1);
});

it("counts an episode once when the feed lists its guid twice", async () => {
    const res = await request(app).post("/podcasts/subscribe").send({ feedUrl: `${feedBase}/dup.xml` });
    expect(res.status).toBe(200);
    const stored = await prisma.podcast.findUniqueOrThrow({ where: { id: res.body.podcast.id } });
    expect(stored.episodeCount).toBe(2);
    expect(await prisma.podcastEpisode.count({ where: { podcastId: stored.id } })).toBe(2);
});

it("stores an Apple id only when Apple says it names the feed, so no one can claim a real show's id", async () => {
    // A member pairs their own feed with show 555's Apple id.
    const impostor = await request(app).post("/podcasts/subscribe").send({ feedUrl: `${feedBase}/impostor.xml`, itunesId: "555" });
    expect(impostor.status).toBe(200);
    expect((await prisma.podcast.findUnique({ where: { id: impostor.body.podcast.id } }))?.itunesId).toBeNull();

    // Following show 555 by its id then reaches the real feed, not the impostor.
    const real = await request(app).post("/podcasts/subscribe").send({ itunesId: "555" });
    expect(real.status).toBe(200);
    expect(real.body.podcast.id).not.toBe(impostor.body.podcast.id);
    const stored = await prisma.podcast.findUnique({ where: { id: real.body.podcast.id } });
    expect([stored?.feedUrl, stored?.itunesId]).toEqual([`${feedBase}/real.xml`, "555"]);
}, 30_000);

it("answers a feed that is not there 404, a host that is down 502, and a page that is not a feed 422", async () => {
    expectLog("error");
    const follow = (path: string) => request(app).post("/podcasts/subscribe").send({ feedUrl: `${feedBase}${path}` });
    expect([(await follow("/gone.xml")).status, (await follow("/down.xml")).status, (await follow("/page.xml")).status]).toEqual([404, 502, 422]);
});
