/**
 * An episode's identity: its guid, else its link, else its title, else its audio address, so items with none of
 * the first three still tell each other apart; an item with no identity at all is not an episode. Real parser and
 * fetch guard; a local server plays the feed host under a public name.
 */
import http from "http";
import type { AddressInfo } from "net";
import { rssParserService } from "../rss-parser";
import { publicUrl, routePublicHost } from "../../__tests__/helpers/publicHost";

const AUDIO = (url: string) => `<enclosure url="${url}" length="1000" type="audio/mpeg"/>`;

const FEED = `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Identity Show</title>
<item>${AUDIO("https://cdn.example.invalid/a.mp3")}</item>
<item>${AUDIO("https://cdn.example.invalid/b.mp3")}</item>
<item><title>All Three</title><link>https://ep.example/all</link><guid>g-all</guid>${AUDIO("https://cdn.example.invalid/all.mp3")}</item>
<item><title>Link And Title</title><link>https://ep.example/link</link>${AUDIO("https://cdn.example.invalid/link.mp3")}</item>
<item><title>Title Only</title>${AUDIO("https://cdn.example.invalid/title.mp3")}</item>
<item><description>A picture is not audio.</description><enclosure url="https://img.example/x.png" length="10" type="image/png"/></item>
<item><description>No enclosure at all.</description></item>
</channel></rss>`;

let host: http.Server;
let base = "";

beforeAll(async () => {
    host = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/rss+xml" });
        res.end(FEED);
    });
    await new Promise<void>((ok) => host.listen(0, "127.0.0.1", () => ok()));
    routePublicHost();
    base = publicUrl((host.address() as AddressInfo).port);
});

afterAll(() => {
    jest.restoreAllMocks();
    return new Promise<void>((ok) => host.close(() => ok()));
});

it("items with no guid, link or title take their own audio address as their guid", async () => {
    const feed = await rssParserService.parseFeed(`${base}/feed.xml`);
    const bare = feed.episodes.filter((e) => e.title === "Unknown Episode");
    expect(bare.map((e) => e.guid)).toEqual([
        "https://cdn.example.invalid/a.mp3",
        "https://cdn.example.invalid/b.mp3",
    ]);
});

it("keeps the guid, then the link, then the title when an item has them", async () => {
    const feed = await rssParserService.parseFeed(`${base}/feed.xml`);
    expect(feed.episodes.map((e) => e.guid)).toEqual([
        "https://cdn.example.invalid/a.mp3",
        "https://cdn.example.invalid/b.mp3",
        "g-all",
        "https://ep.example/link",
        "Title Only",
    ]);
});

it("an item with no guid, link, title or usable audio address is not an episode", async () => {
    const feed = await rssParserService.parseFeed(`${base}/feed.xml`);
    expect(feed.episodes).toHaveLength(5);
});
