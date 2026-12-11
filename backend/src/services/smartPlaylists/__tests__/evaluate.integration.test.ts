/**
 * Evaluation against a real library: the tree decides which songs hold, the sort orders them and
 * the limit keeps the first ones, all in the database. Each operator family is run over rows that
 * hold and rows that do not, and the playable-song rule is what excludes a missing or corrupt
 * file and a song off a library album — never a person's rules. Every read binds the caller's user
 * id, so another person's plays and likes never reach the answer.
 */

import { AlbumLocation, SmartPlaylistSortDir, SmartPlaylistSortField } from "@prisma/client";
import { prisma } from "../../../utils/db";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";
import { evaluateSmartPlaylistIds } from "../evaluation";
import { validateRules, type RuleTree, type SmartPlaylistSpec } from "../rules";

const MARK = "zz-smart-eval";

let owner: string;
let other: string;
let art1: string;
let art2: string;

/** The songs, by the name the assertions use. */
const ids: Record<string, string> = {};

/** The albums, by the name the assertions use. */
const albumIds: Record<string, string> = {};

const group = (children: unknown[], match: "all" | "any" = "all") => ({ kind: "group", match, children });
const rule = (field: string, op: string, value?: unknown) => ({ kind: "rule", field, op, ...(value === undefined ? {} : { value }) });
const rules = (children: unknown[], match: "all" | "any" = "all"): RuleTree => validateRules({ version: 1, root: group(children, match) });

/** The spec every test evaluates: no sort matters here unless the test names one. */
const spec = (tree: RuleTree, over: Partial<SmartPlaylistSpec> = {}): SmartPlaylistSpec => ({
    rules: tree,
    sortField: SmartPlaylistSortField.TITLE,
    sortDir: SmartPlaylistSortDir.ASC,
    limit: 500,
    ...over,
});

/** The songs `tree` holds, named as the fixture names them, in the order the query returned them. */
async function matching(tree: RuleTree, over: Partial<SmartPlaylistSpec> = {}): Promise<string[]> {
    const found = await evaluateSmartPlaylistIds(owner, spec(tree, over));
    return found.map((id) => Object.entries(ids).find(([, value]) => value === id)?.[0] ?? id);
}

async function cleanup() {
    await prisma.user.deleteMany({ where: { username: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { name: { startsWith: MARK } } });
    await prisma.genre.deleteMany({ where: { name: { startsWith: MARK } } });
}

beforeAll(async () => {
    await cleanup();
    owner = (await prisma.user.create({ data: { username: `${MARK}-owner`, passwordHash: "x" } })).id;
    other = (await prisma.user.create({ data: { username: `${MARK}-other`, passwordHash: "x" } })).id;

    // Alpha's albums show its own "Rock" when the album says nothing; Beta and its album say nothing
    // anywhere, so the song on it shows no genre at all.
    const alpha = await prisma.artist.create({
        data: { name: `${MARK} Alpha`, identityKey: `${MARK}-alpha`, genres: [`${MARK} Rock`] },
    });
    const beta = await prisma.artist.create({ data: { name: `${MARK} Beta`, identityKey: `${MARK}-beta` } });
    art1 = alpha.id;
    art2 = beta.id;

    const album = async (
        artistId: string,
        title: string,
        year: number | null,
        createdAt: string,
        genres: string[] | null,
        location: AlbumLocation = AlbumLocation.LIBRARY,
    ) =>
        (
            await prisma.album.create({
                data: {
                    rgMbid: `${MARK}-${title}`,
                    identityKey: `${MARK}-${title}`,
                    primaryType: "Album",
                    title: `${MARK} ${title}`,
                    artistId,
                    year,
                    createdAt: new Date(createdAt),
                    ...(genres ? { genres } : {}),
                    location,
                },
            })
        ).id;

    const blue = await album(art1, "Blue Album", 2001, "2020-01-01T00:00:00Z", [`${MARK} Rock`]);
    const red = await album(art2, "Red Album", 2010, "2021-06-01T00:00:00Z", null);
    const blank = await album(art1, "Blank Album", null, "2022-01-01T00:00:00Z", null);
    const away = await album(art1, "Away Album", 2020, "2020-02-01T00:00:00Z", [`${MARK} Rock`], AlbumLocation.DISCOVER);
    albumIds.blue = blue;
    albumIds.red = red;

    const song = async (
        name: string,
        albumId: string,
        data: { duration: number; bpm?: number | null; moodTags?: string[]; corrupt?: boolean; missing?: boolean },
    ) =>
        (
            await prisma.track.create({
                data: {
                    title: `${MARK} ${name}`,
                    albumId,
                    trackNo: Object.keys(ids).length + 1,
                    duration: data.duration,
                    filePath: `/${MARK}/${name}.flac`,
                    fileModified: new Date(),
                    fileSize: 1,
                    ...(data.bpm !== undefined ? { bpm: data.bpm } : {}),
                    ...(data.moodTags !== undefined ? { moodTags: data.moodTags } : {}),
                    ...(data.corrupt ? { corrupt: true } : {}),
                    ...(data.missing ? { missingSince: new Date() } : {}),
                },
            })
        ).id;

    ids.blueMonday = await song("Blue Monday", blue, { duration: 200, bpm: 120, moodTags: ["happy"] });
    ids.blueTuesday = await song("Blue Tuesday", blue, { duration: 300, moodTags: [] });
    ids.greenField = await song("Green Field", red, { duration: 100, bpm: 90, moodTags: ["calm", "dreamy"] });
    ids.blank = await song("Blank", blank, { duration: 250 });
    ids.away = await song("Away Song", away, { duration: 200, bpm: 120, moodTags: ["happy"] });
    ids.corrupt = await song("Corrupt", blue, { duration: 200, bpm: 120, moodTags: ["happy"], corrupt: true });
    ids.missing = await song("Missing", blue, { duration: 200, bpm: 120, moodTags: ["happy"], missing: true });

    // One song answers to a genre of its own ("Punk Rock"); the rest show what their album or its artist shows.
    const punk = await prisma.genre.create({ data: { name: `${MARK} Punk Rock` } });
    await prisma.trackGenre.create({ data: { trackId: ids.blueTuesday, genreId: punk.id, rank: 0 } });

    await prisma.likedTrack.create({ data: { userId: owner, trackId: ids.blueMonday } });
    await prisma.likedTrack.create({ data: { userId: other, trackId: ids.greenField } });

    // The owner's listens: three of Blue Monday (each on its own day, well past the song's length),
    // one of Blue Tuesday, none of the rest. The other person's listens stay theirs.
    const plays: Array<[string, string, string]> = [
        [owner, ids.blueMonday, "2026-10-01T12:00:00Z"],
        [owner, ids.blueMonday, "2026-10-11T12:00:00Z"],
        [owner, ids.blueMonday, "2026-10-21T12:00:00Z"],
        [owner, ids.blueTuesday, "2026-11-25T12:00:00Z"],
        [other, ids.greenField, "2026-11-01T12:00:00Z"],
        [other, ids.greenField, "2026-11-02T12:00:00Z"],
    ];
    for (const [userId, trackId, playedAt] of plays) {
        await prisma.play.create({ data: { userId, trackId, playedAt: new Date(playedAt), source: "LIBRARY", heard: true } });
    }
});

afterAll(async () => {
    await cleanup();
    await closeEngineConnections();
});

describe("which songs hold", () => {
    it("offers only playable songs: a song off a library album, with its file there and read", async () => {
        const all = await matching(rules([rule("duration", "greater", 0)]));
        expect(all.sort()).toEqual(["blank", "blueMonday", "blueTuesday", "greenField"].sort());
    });

    it("holds what an AND group says: every child", async () => {
        expect(
            (await matching(rules([rule("title", "contains", "Blue"), rule("year", "is", 2001)]))).sort(),
        ).toEqual(["blueMonday", "blueTuesday"].sort());
    });

    it("holds what an OR group says: one child", async () => {
        expect(
            (await matching(rules([rule("title", "is", `${MARK} Blue Monday`), rule("duration", "less", 150)], "any"))).sort(),
        ).toEqual(["blueMonday", "greenField"].sort());
    });

    it("holds what nested groups say: the inner groups decide together", async () => {
        const tree = rules([
            rule("year", "greater", 2000),
            group(
                [
                    rule("title", "startsWith", `${MARK} Blue`),
                    group([rule("bpm", "isEmpty"), rule("title", "contains", "Blank")]),
                ],
                "any",
            ),
        ]);
        // Blank's album shows no year, and a year comparison says nothing about it: it is not in.
        expect((await matching(tree)).sort()).toEqual(["blueMonday", "blueTuesday"].sort());
    });
});

describe("the operator families", () => {
    it("text: is, isNot, contains, notContains, startsWith, on the shown title", async () => {
        expect(await matching(rules([rule("title", "is", `${MARK} Blue Monday`)]))).toEqual(["blueMonday"]);
        // The same name in another case matches too: text comparison is case-blind in every script.
        expect(await matching(rules([rule("title", "is", `${MARK.toLowerCase()} blue monday`)]))).toEqual(["blueMonday"]);
        expect((await matching(rules([rule("title", "isNot", `${MARK} Blue Monday`)]))).sort()).toEqual(
            ["blank", "blueTuesday", "greenField"].sort(),
        );
        expect((await matching(rules([rule("title", "contains", "lue")]))).sort()).toEqual(
            ["blueMonday", "blueTuesday"].sort(),
        );
        expect((await matching(rules([rule("title", "notContains", "lue")]))).sort()).toEqual(
            ["blank", "greenField"].sort(),
        );
        expect((await matching(rules([rule("title", "startsWith", `${MARK} Blue`)]))).sort()).toEqual(
            ["blueMonday", "blueTuesday"].sort(),
        );
    });

    it("album: matches by Album.id, the song's album row", async () => {
        expect((await matching(rules([rule("albumId", "is", albumIds.blue)]))).sort()).toEqual(["blueMonday", "blueTuesday"]);
        expect(await matching(rules([rule("albumId", "is", albumIds.red)]))).toEqual(["greenField"]);
        // A plain title is not an id: it finds nothing rather than every album of a title.
        expect(await matching(rules([rule("albumId", "is", `${MARK} Red Album`)]))).toEqual([]);
    });

    it("artist: matches by Artist.id, the album's own artist", async () => {
        expect((await matching(rules([rule("artistId", "is", art1)]))).sort()).toEqual(
            ["blank", "blueMonday", "blueTuesday"].sort(),
        );
        expect(await matching(rules([rule("artistId", "is", art2)]))).toEqual(["greenField"]);
        // The album artist is the same stored relation, so it answers the same.
        expect((await matching(rules([rule("albumArtistId", "is", art1)]))).sort()).toEqual(
            ["blank", "blueMonday", "blueTuesday"].sort(),
        );
        // A plain name is not an id: it finds nothing rather than every song of a name.
        expect(await matching(rules([rule("artistId", "is", `${MARK} Alpha`)]))).toEqual([]);
    });

    it("genre: the shown genres, exact or holding it or starting with it, and empty where none shows", async () => {
        expect((await matching(rules([rule("genre", "is", `${MARK} rock`)]))).sort()).toEqual(
            ["blank", "blueMonday"].sort(),
        );
        expect((await matching(rules([rule("genre", "contains", "rock")]))).sort()).toEqual(
            ["blank", "blueMonday", "blueTuesday"].sort(),
        );
        expect(await matching(rules([rule("genre", "startsWith", `${MARK} Punk`)]))).toEqual(["blueTuesday"]);
        expect((await matching(rules([rule("genre", "isNot", `${MARK} Rock`)]))).sort()).toEqual(
            ["blueTuesday", "greenField"].sort(),
        );
        expect(await matching(rules([rule("genre", "is", `${MARK} Nowhere`)]))).toEqual([]);
        // Green Field shows no genre at all: its album and its artist say nothing anywhere.
        expect(await matching(rules([rule("genre", "isEmpty")]))).toEqual(["greenField"]);
        expect((await matching(rules([rule("genre", "isNotEmpty")]))).sort()).toEqual(
            ["blank", "blueMonday", "blueTuesday"].sort(),
        );
    });

    it("year: the shown year, whole, and empty where the album has none", async () => {
        expect((await matching(rules([rule("year", "is", 2001)]))).sort()).toEqual(["blueMonday", "blueTuesday"].sort());
        expect((await matching(rules([rule("year", "between", [2000, 2005])]))).sort()).toEqual(
            ["blueMonday", "blueTuesday"].sort(),
        );
        expect((await matching(rules([rule("year", "greater", 2005)]))).sort()).toEqual(["greenField"]);
        expect(await matching(rules([rule("year", "isEmpty")]))).toEqual(["blank"]);
        // "is not" keeps a song whose album shows no year: it is not that year either.
        expect((await matching(rules([rule("year", "isNot", 2001)]))).sort()).toEqual(["blank", "greenField"].sort());
    });

    it("duration and bpm: numbers, and bpm empty until analysis", async () => {
        expect((await matching(rules([rule("duration", "less", 225)]))).sort()).toEqual(
            ["blueMonday", "greenField"].sort(),
        );
        expect((await matching(rules([rule("duration", "between", [250, 400])]))).sort()).toEqual(
            ["blank", "blueTuesday"].sort(),
        );
        expect(await matching(rules([rule("bpm", "is", 120)]))).toEqual(["blueMonday"]);
        expect((await matching(rules([rule("bpm", "isEmpty")]))).sort()).toEqual(["blank", "blueTuesday"].sort());
    });

    it("mood: the tags the song carries, and empty where it carries none", async () => {
        expect(await matching(rules([rule("mood", "is", "happy")]))).toEqual(["blueMonday"]);
        expect((await matching(rules([rule("mood", "isNot", "happy")]))).sort()).toEqual(
            ["blank", "blueTuesday", "greenField"].sort(),
        );
        expect((await matching(rules([rule("mood", "isEmpty")]))).sort()).toEqual(["blank", "blueTuesday"].sort());
    });

    it("play count: the owner's listens, folded, and no one else's", async () => {
        expect(await matching(rules([rule("playCount", "greater", 2)]))).toEqual(["blueMonday"]);
        expect(await matching(rules([rule("playCount", "between", [1, 2])]))).toEqual(["blueTuesday"]);
        expect((await matching(rules([rule("playCount", "is", 0)]))).sort()).toEqual(["blank", "greenField"].sort());
    });

    it("last played: the owner's most recent listen, and empty where they never played it", async () => {
        expect(await matching(rules([rule("lastPlayedAt", "greater", "2026-11-01")]))).toEqual(["blueTuesday"]);
        expect((await matching(rules([rule("lastPlayedAt", "less", "2026-11-01")]))).sort()).toEqual(["blueMonday"]);
        expect((await matching(rules([rule("lastPlayedAt", "isEmpty")]))).sort()).toEqual(["blank", "greenField"].sort());
        // "is not" keeps a song with nothing on record: never played is not on that day or at that moment either.
        expect((await matching(rules([rule("lastPlayedAt", "isNot", "2026-11-25")]))).sort()).toEqual(
            ["blueMonday", "blank", "greenField"].sort(),
        );
        expect((await matching(rules([rule("lastPlayedAt", "isNot", "2026-11-25T12:00:00Z")]))).sort()).toEqual(
            ["blueMonday", "blank", "greenField"].sort(),
        );
    });

    it("date added: when the song's album first arrived, and a day bounds its whole day", async () => {
        expect((await matching(rules([rule("dateAdded", "less", "2021-01-01")]))).sort()).toEqual(
            ["blueMonday", "blueTuesday"].sort(),
        );
        // The upper bound is a day, so its whole day is covered.
        expect(await matching(rules([rule("dateAdded", "between", ["2021-01-01", "2021-12-31"])]))).toEqual(["greenField"]);
        // "is" a day is that day: Blank's album arrived at the day's first moment.
        expect(await matching(rules([rule("dateAdded", "is", "2022-01-01")]))).toEqual(["blank"]);
    });

    it("liked and liked at: whether and when the owner liked the song, theirs alone", async () => {
        expect(await matching(rules([rule("liked", "is", true)]))).toEqual(["blueMonday"]);
        expect((await matching(rules([rule("liked", "is", false)]))).sort()).toEqual(
            ["blank", "blueTuesday", "greenField"].sort(),
        );
        const others = await evaluateSmartPlaylistIds(other, spec(rules([rule("liked", "is", true)])));
        expect(others).toEqual([ids.greenField]);
        expect(await matching(rules([rule("likedAt", "isNotEmpty")]))).toEqual(["blueMonday"]);
        expect((await matching(rules([rule("likedAt", "isEmpty")]))).sort()).toEqual(
            ["blank", "blueTuesday", "greenField"].sort(),
        );
        // "is not" a day keeps a song the owner never liked: not liked is not on that day either.
        expect((await matching(rules([rule("likedAt", "isNot", "2026-01-01")]))).sort()).toEqual(
            ["blank", "blueMonday", "blueTuesday", "greenField"].sort(),
        );
    });

    it("never sees another person's plays or likes", async () => {
        // Green Field is the other person's most played and most recently played song; for the owner it is unheard.
        const theirs = await evaluateSmartPlaylistIds(
            other,
            spec(rules([rule("playCount", "greater", 1)]), { sortField: SmartPlaylistSortField.PLAY_COUNT }),
        );
        expect(theirs).toEqual([ids.greenField]);
        // The same rule for the owner holds only their own most played song, and never the other person's.
        expect(await matching(rules([rule("playCount", "greater", 1)]))).toEqual(["blueMonday"]);
    });

    it("binds a hostile value instead of running it, and finds nothing", async () => {
        const hostile = "'; DROP TABLE \"Track\"; --";
        await expect(matching(rules([rule("title", "is", hostile)]))).resolves.toEqual([]);
        await expect(matching(rules([rule("title", "contains", hostile)]))).resolves.toEqual([]);
        await expect(
            matching(rules([rule("artistId", "is", hostile), rule("title", "startsWith", hostile)], "any")),
        ).resolves.toEqual([]);
    });
});

describe("order and limit", () => {
    const all = rules([rule("duration", "greater", 0)]);

    it("sorts by title, album, artist, year, duration, date added and the listens, both ways", async () => {
        const titleAsc = await matching(all, { sortField: SmartPlaylistSortField.TITLE, sortDir: SmartPlaylistSortDir.ASC });
        expect(titleAsc).toEqual(["blank", "blueMonday", "blueTuesday", "greenField"]);
        const titleDesc = await matching(all, { sortField: SmartPlaylistSortField.TITLE, sortDir: SmartPlaylistSortDir.DESC });
        expect([...titleDesc].reverse()).toEqual(titleAsc);

        const byDuration = await matching(all, { sortField: SmartPlaylistSortField.DURATION, sortDir: SmartPlaylistSortDir.ASC });
        expect(byDuration).toEqual(["greenField", "blueMonday", "blank", "blueTuesday"]);

        const byAdded = await matching(all, { sortField: SmartPlaylistSortField.DATE_ADDED, sortDir: SmartPlaylistSortDir.ASC });
        // The two songs of one album share its date, so which comes first is the id tiebreak.
        expect(new Set(byAdded.slice(0, 2))).toEqual(new Set(["blueMonday", "blueTuesday"]));
        expect(byAdded.slice(2)).toEqual(["greenField", "blank"]);

        const byPlays = await matching(all, { sortField: SmartPlaylistSortField.PLAY_COUNT, sortDir: SmartPlaylistSortDir.DESC });
        expect(byPlays[0]).toBe("blueMonday");
        expect(byPlays[1]).toBe("blueTuesday");

        const byListened = await matching(all, { sortField: SmartPlaylistSortField.LAST_PLAYED, sortDir: SmartPlaylistSortDir.DESC });
        expect(byListened[0]).toBe("blueTuesday");
        expect(byListened[1]).toBe("blueMonday");
        // A song the owner never played sorts after one they did, in both directions.
        expect(new Set(byListened.slice(2))).toEqual(new Set(["blank", "greenField"]));
        const byListenedAsc = await matching(all, { sortField: SmartPlaylistSortField.LAST_PLAYED, sortDir: SmartPlaylistSortDir.ASC });
        expect(byListenedAsc.slice(2)).toEqual(byListened.slice(2));

        const byAlbum = await matching(all, { sortField: SmartPlaylistSortField.ALBUM, sortDir: SmartPlaylistSortDir.ASC });
        expect(byAlbum[0]).toBe("blank");
        expect(byAlbum[3]).toBe("greenField");
        expect(new Set(byAlbum.slice(1, 3))).toEqual(new Set(["blueMonday", "blueTuesday"]));

        const byYear = await matching(all, { sortField: SmartPlaylistSortField.YEAR, sortDir: SmartPlaylistSortDir.DESC });
        expect(byYear[0]).toBe("greenField");
        expect(new Set(byYear.slice(1, 3))).toEqual(new Set(["blueMonday", "blueTuesday"]));
        // A song whose album shows no year sorts after one that does, in both directions.
        expect(byYear[3]).toBe("blank");
        const byYearAsc = await matching(all, { sortField: SmartPlaylistSortField.YEAR, sortDir: SmartPlaylistSortDir.ASC });
        expect(byYearAsc[3]).toBe("blank");
        expect(byYearAsc[2]).toBe("greenField");
    });

    it("orders randomly with no order to it, but every song once", async () => {
        const first = await matching(all, { sortField: SmartPlaylistSortField.RANDOM });
        const second = await matching(all, { sortField: SmartPlaylistSortField.RANDOM });
        expect(new Set(first)).toEqual(new Set(["blank", "blueMonday", "blueTuesday", "greenField"]));
        expect(new Set(second)).toEqual(new Set(first));
    });

    it("keeps the first `limit` songs after the sort", async () => {
        const two = await matching(all, { sortField: SmartPlaylistSortField.TITLE, sortDir: SmartPlaylistSortDir.ASC, limit: 2 });
        expect(two).toEqual(["blank", "blueMonday"]);
        const one = await matching(all, { sortField: SmartPlaylistSortField.DURATION, sortDir: SmartPlaylistSortDir.ASC, limit: 1 });
        expect(one).toEqual(["greenField"]);
    });

    it("keeps its answers stable across reads, breaking ties by song id", async () => {
        const first = await matching(all, { sortField: SmartPlaylistSortField.PLAY_COUNT, sortDir: SmartPlaylistSortDir.DESC });
        const again = await matching(all, { sortField: SmartPlaylistSortField.PLAY_COUNT, sortDir: SmartPlaylistSortDir.DESC });
        expect(again).toEqual(first);
        // The two unheard songs tie at zero listens and come out in song-id order.
        const zeroTies = first.slice(2);
        const byId = [...zeroTies].sort((a, b) => (ids[a] < ids[b] ? -1 : 1));
        expect(zeroTies).toEqual(byId);
    });

    it("keeps a limit above 500, and every match when the spec names no limit", async () => {
        // 505 songs of their own album: enough that the old 500 cap would cut the result short.
        const bulkArtist = await prisma.artist.create({
            data: { name: `${MARK} Bulk`, identityKey: `${MARK}-bulk` },
        });
        const bulkAlbum = await prisma.album.create({
            data: {
                rgMbid: `${MARK}-bulk-album`,
                identityKey: `${MARK}-bulk-album`,
                primaryType: "Album",
                title: `${MARK} Bulk Album`,
                artistId: bulkArtist.id,
                location: AlbumLocation.LIBRARY,
            },
        });
        await prisma.track.createMany({
            data: Array.from({ length: 505 }, (_, i) => ({
                title: `${MARK} Bulk Song ${i}`,
                albumId: bulkAlbum.id,
                trackNo: i + 1,
                duration: 100,
                filePath: `/${MARK}/bulk-${i}.flac`,
                fileModified: new Date(),
                fileSize: 1,
            })),
        });

        try {
            const tree = rules([rule("title", "contains", `${MARK} Bulk`)]);
            const capped = await evaluateSmartPlaylistIds(owner, spec(tree, { limit: 501 }));
            expect(capped).toHaveLength(501);
            const every = await evaluateSmartPlaylistIds(owner, spec(tree, { limit: null }));
            expect(every).toHaveLength(505);
        } finally {
            // The fixture's other rules match every song, so the bulk rows leave before the next test.
            await prisma.artist.delete({ where: { id: bulkArtist.id } });
        }
    });
});

describe("the query itself", () => {
    it("runs one parameterized query: a value that looks like SQL is a value", async () => {
        const tree = rules([
            rule("title", "contains", "Blue"),
            rule("albumId", "isNot", "'; DELETE FROM \"Play\"; --"),
        ]);
        const found = await matching(tree);
        expect(found.sort()).toEqual(["blueMonday", "blueTuesday"].sort());
        // Every play row of the fixture is still there: the value above was compared, never run.
        const plays = await prisma.play.count({ where: { userId: { in: [owner, other] } } });
        expect(plays).toBe(6);
    });
});
