/**
 * Feed items whose only identity is their audio address: two of them store as two episodes, a later refresh
 * matches and updates those rows instead of inserting duplicates, and an address change without other identity
 * is a new episode while the stored row keeps its guid. Real parser, refresh and suite database; a local
 * server plays the feed host under a public name.
 */
import http from "http";
import type { AddressInfo } from "net";
import { prisma } from "../../utils/db";
import { refreshPodcastFeed } from "../podcastRefresh";
import { publicUrl, routePublicHost } from "../../__tests__/helpers/publicHost";

jest.setTimeout(30_000);

const P = "zz-feedidentity";
const A = "https://cdn.example.invalid/identity-a.mp3";
const B = "https://cdn.example.invalid/identity-b.mp3";

// Two items with no guid, link or title, only an audio enclosure; the second refresh gives them a longer length.
const feed = (duration: string, firstUrl = A) => `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Identity Show</title>
<item><itunes:duration>${duration}</itunes:duration><enclosure url="${firstUrl}" length="1000" type="audio/mpeg"/></item>
<item><itunes:duration>${duration}</itunes:duration><enclosure url="${B}" length="1000" type="audio/mpeg"/></item>
</channel></rss>`;

let host: http.Server;
let feedUrl = "";
let servedDuration = "1800";
let servedFirst = A;

async function clean() {
    await prisma.podcastEpisode.deleteMany({ where: { podcastId: P } });
    await prisma.podcast.deleteMany({ where: { id: P } });
}

beforeAll(async () => {
    host = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/rss+xml" });
        res.end(feed(servedDuration, servedFirst));
    });
    await new Promise<void>((ok) => host.listen(0, "127.0.0.1", () => ok()));
    routePublicHost();
    feedUrl = `${publicUrl((host.address() as AddressInfo).port)}/${P}.xml`;
    await clean();
    await prisma.podcast.create({ data: { id: P, feedUrl, title: "Identity Show", categoryIds: [1] } });
});

afterAll(async () => {
    jest.restoreAllMocks();
    await clean();
    await new Promise<void>((ok) => host.close(() => ok()));
});

it("stores two enclosure-only items as two episodes named by their audio address", async () => {
    expect(await refreshPodcastFeed(P)).toEqual({ newEpisodesCount: 2, totalEpisodes: 2 });

    const stored = await prisma.podcastEpisode.findMany({ where: { podcastId: P }, orderBy: { guid: "asc" } });
    expect(stored.map((e) => [e.guid, e.audioUrl, e.duration])).toEqual([
        [A, A, 1800],
        [B, B, 1800],
    ]);
    expect((await prisma.podcast.findUniqueOrThrow({ where: { id: P } })).episodeCount).toBe(2);
});

it("a later refresh matches and updates those episodes instead of inserting duplicates", async () => {
    servedDuration = "2400";
    expect(await refreshPodcastFeed(P)).toEqual({ newEpisodesCount: 0, totalEpisodes: 2 });

    const stored = await prisma.podcastEpisode.findMany({ where: { podcastId: P }, orderBy: { guid: "asc" } });
    expect(stored).toHaveLength(2);
    expect(stored.map((e) => [e.guid, e.duration])).toEqual([[A, 2400], [B, 2400]]);
    expect((await prisma.podcast.findUniqueOrThrow({ where: { id: P } })).episodeCount).toBe(2);
});

it("an episode whose audio address changed without other identity is a new episode, and the stored guid never changes", async () => {
    const moved = "https://cdn.example.invalid/identity-moved.mp3";
    servedFirst = moved;
    expect(await refreshPodcastFeed(P)).toEqual({ newEpisodesCount: 1, totalEpisodes: 2 });

    const guids = (await prisma.podcastEpisode.findMany({ where: { podcastId: P }, select: { guid: true } })).map((e) => e.guid);
    expect(guids.sort()).toEqual([A, B, moved].sort());
    // The row stored under the old address keeps it: a refresh never rewrites a stored guid.
    expect(await prisma.podcastEpisode.count({ where: { podcastId: P, guid: A, audioUrl: A } })).toBe(1);
});
