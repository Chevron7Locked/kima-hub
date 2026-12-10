/**
 * A feed's sizes, lengths, numbers and dates are its word, not a fact: one too big to store, or not a whole number, is
 * kept as unknown, and neither it nor a NUL or half a surrogate pair stops the show's other episodes being stored. A
 * real size past 2 GiB is stored whole and Subsonic gives it whole. Real parser, refresh, Subsonic router and suite
 * database; a local server plays the feed host.
 */
import http from "http";
import type { AddressInfo } from "net";
import express from "express";
import request from "supertest";
import { prisma } from "../../utils/db";
import { rssParserService } from "../rss-parser";
import { refreshPodcastFeed } from "../podcastRefresh";
import { podcastRouter } from "../../routes/subsonic/podcasts";
import { publicUrl, routePublicHost } from "../../__tests__/helpers/publicHost";

const P = "zz-feednums";
const BIG = 4294967295;

const item = (guid: string, enclosureLength: string, extra = "", year = "2026", title = guid) => `<item>
<title>${title}</title><guid>${guid}</guid><pubDate>Mon, 13 Oct ${year} 10:00:00 GMT</pubDate>${extra}
<enclosure url="https://cdn.example.invalid/${guid}.mp3" length="${enclosureLength}" type="audio/mpeg"/></item>`;

const FEED = `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Numbers Show</title>
${item("big", String(BIG), "<itunes:duration>1:02:03</itunes:duration><itunes:episode>12</itunes:episode><itunes:season>2</itunes:season>")}
${item("huge", "99999999999999999999", "<itunes:duration>99999999999</itunes:duration><itunes:episode>9999999999</itunes:episode>")}
${item("junk", "abc", "<itunes:duration>ab:cd</itunes:duration><itunes:season>-3</itunes:season>")}
${item("zero", "0", "<itunes:duration>-40</itunes:duration>")}
${item("plain", "1000", "<itunes:duration>2400</itunes:duration>")}
${item("trail", "1000abc", "<itunes:duration>2147483648</itunes:duration><itunes:episode>12.5</itunes:episode><itunes:season>2147483648</itunes:season>")}
${item("odd", "1e9", "<description>Half &#xD800; pair</description>", "20261", "Odd\u0000Show")}
</channel></rss>`;

let host: http.Server;
let feedUrl = "";

const app = express()
    .use((req: any, _res, next) => { req.user = { id: `${P}-user`, username: `${P}-user`, role: "user" }; next(); })
    .use("/", podcastRouter);

async function clean() {
    await prisma.podcast.deleteMany({ where: { id: P } });
    await prisma.user.deleteMany({ where: { id: `${P}-user` } });
}

beforeAll(async () => {
    host = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/rss+xml" });
        res.end(FEED);
    });
    await new Promise<void>((ok) => host.listen(0, "127.0.0.1", () => ok()));
    routePublicHost();
    feedUrl = `${publicUrl((host.address() as AddressInfo).port)}/${P}.xml`;
    await clean();
    await prisma.user.create({ data: { id: `${P}-user`, username: `${P}-user`, passwordHash: "x", role: "user" } });
    await prisma.podcast.create({ data: { id: P, feedUrl, title: "Numbers Show", categoryIds: [1] } });
    await prisma.podcastSubscription.create({ data: { userId: `${P}-user`, podcastId: P } });
});

afterAll(async () => {
    jest.restoreAllMocks();
    await clean();
    await new Promise<void>((ok) => host.close(() => ok()));
});

it("reads a whole number it can store, and anything else as unknown", async () => {
    const feed = await rssParserService.parseFeed(feedUrl);
    if (feed.notModified) throw new Error("a first read is never not modified");
    const byGuid = Object.fromEntries(feed.episodes.map((e) => [e.guid, e]));
    expect(byGuid.big).toMatchObject({ fileSize: BIG, duration: 3723, episodeNumber: 12, season: 2 });
    expect(byGuid.huge).toMatchObject({ fileSize: undefined, duration: 0, episodeNumber: undefined });
    expect(byGuid.junk).toMatchObject({ fileSize: undefined, duration: 0, season: undefined });
    expect(byGuid.zero).toMatchObject({ fileSize: undefined, duration: 0 });
    expect(byGuid.plain).toMatchObject({ fileSize: 1000, duration: 2400 });
    expect(byGuid.trail).toMatchObject({ fileSize: undefined, duration: 0, episodeNumber: undefined, season: undefined });
    expect(byGuid.odd).toMatchObject({ fileSize: undefined, title: "OddShow", publishedGiven: false });
    expect(byGuid.odd.description).toBe("Half \uFFFD pair");
});

it("stores every episode, a size past 2 GiB whole, and Subsonic gives that size whole", async () => {
    expect(await refreshPodcastFeed(P)).toEqual({ newEpisodesCount: 7, totalEpisodes: 7 });
    const big = await prisma.podcastEpisode.findFirstOrThrow({ where: { podcastId: P, guid: "big" } });
    expect(big.fileSize).toBe(BigInt(BIG));

    const res = await request(app).get("/getPodcastEpisode.view").query({ f: "json", id: big.id }).expect(200);
    expect(res.body["subsonic-response"].podcastEpisode.size).toBe(BIG);
});

it("a second refresh of the same feed changes nothing", async () => {
    const before = await prisma.podcastEpisode.findMany({ where: { podcastId: P }, orderBy: { guid: "asc" } });
    const update = jest.spyOn(prisma.podcastEpisode, "updateMany");
    await prisma.podcast.update({ where: { id: P }, data: { feedEtag: null, feedLastModified: null } });
    expect(await refreshPodcastFeed(P)).toEqual({ newEpisodesCount: 0, totalEpisodes: 7 });
    expect(update).not.toHaveBeenCalled();
    expect(await prisma.podcastEpisode.findMany({ where: { podcastId: P }, orderBy: { guid: "asc" } })).toEqual(before);
});
