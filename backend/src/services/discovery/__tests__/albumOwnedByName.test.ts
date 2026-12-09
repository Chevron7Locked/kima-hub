/**
 * Discover skips an album the user owns under another id. Two rules, either one counts: the strict one (same artist
 * once folded, agreeing titles) and the fuzzy one (artist and title both 75% alike, the artist sharing its first word).
 * A longer artist or album name that merely contains the asked one is not the same album.
 */
import { prisma } from "../../../utils/db";
import * as normalization from "../../../utils/normalization";
import { DiscoverySeeding } from "../discoverySeeding";
import { forgetOwnedIndex } from "../ownedIndexVersion";
import { useNoLidarr } from "../../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";

jest.setTimeout(60_000);

const P = "zz-obn_";
const USER = `${P}user`;

let seeding: DiscoverySeeding;
const owned = (artistName: string, albumTitle: string, artistMbid: string | null = null): Promise<boolean> =>
    seeding.isOwnedUnderName(artistName, albumTitle, artistMbid);

async function wipeRows() {
    await prisma.discoveryAlbum.deleteMany({ where: { userId: USER } });
    await prisma.ownedAlbum.deleteMany({ where: { artistId: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
}

type Owned = { title: string; artistName: string; artistMbid?: string | null };
const artistRow = (id: string, name: string, mbid: string | null = null) => ({
    id: `${P}ar${id}`, name, mbid, identityKey: `${P}ar${id}`,
});
const albumRow = (id: string, artistId: string, title: string) => ({
    id: `${P}al${id}`, artistId: `${P}ar${artistId}`, title, identityKey: `${P}al${id}`,
    rgMbid: `${P}rg${id}`, primaryType: "Album", location: "LIBRARY" as const,
});

/** Library albums, and ownership records whose album row is gone (their title comes from a suggestion). */
async function library(albums: Owned[], refs: Array<{ rgMbid: string; artistName: string; title: string }> = []) {
    await prisma.artist.createMany({
        data: [
            ...albums.map((a, i) => artistRow(`${i}`, a.artistName, a.artistMbid ?? null)),
            ...refs.map((r, i) => artistRow(`ref${i}`, r.artistName)),
        ],
    });
    await prisma.album.createMany({ data: albums.map((a, i) => albumRow(`${i}`, `${i}`, a.title)) });
    for (const [i, r] of refs.entries()) {
        await prisma.ownedAlbum.create({ data: { artistId: `${P}arref${i}`, rgMbid: r.rgMbid, source: "discovery_liked" } });
        await prisma.discoveryAlbum.create({
            data: {
                userId: USER, rgMbid: r.rgMbid, artistName: r.artistName, albumTitle: r.title,
                weekStartDate: new Date(), status: "LIKED", similarity: 0.9, tier: "core",
            },
        });
    }
}

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await wipeRows();
    await useNoLidarr();
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x" } });
});
beforeEach(async () => {
    await wipeRows();
    forgetOwnedIndex();
    seeding = new DiscoverySeeding();
});
afterAll(async () => {
    await wipeRows();
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("does not count another artist whose name contains the asked one", async () => {
    await library([{ title: "Once in a Long, Long While...", artistName: "Low Roar" }]);

    expect(await owned("Low", "Once in a Long, Long While...")).toBe(false);
});

it("does not count an album whose title contains the asked one", async () => {
    await library([{ title: "Trust Me", artistName: "Low" }]);

    expect(await owned("Low", "Trust")).toBe(false);
});

it("counts another edition of the same album", async () => {
    await library([{ title: "Trust (Deluxe Edition)", artistName: "low" }]);

    expect(await owned("Low", "Trust")).toBe(true);
});

it("counts an album kept under its release-group id", async () => {
    await library([], [{ rgMbid: `${P}rg-kept`, artistName: "Low", title: "Trust" }]);

    expect(await owned("Low", "trust")).toBe(true);
});

describe("each rule still counts on its own", () => {
    it("fuzzy only: a title one letter off, and a leading article on the artist", async () => {
        await library([{ title: "Moon Pixx", artistName: "The Beatles" }]);

        expect(await owned("Beatles", "Moon Pix")).toBe(true);
    });

    it("strict only: a title that differs only in spacing, which similarity scores as 0", async () => {
        await library([{ title: "MoonPix", artistName: "Cat Power" }]);

        expect(await owned("Cat Power", "Moon Pix")).toBe(true);
    });

    it("strict only: a one-letter artist name, which the fuzzy rule never asks about", async () => {
        await library([{ title: "Los Angeles", artistName: "X" }]);

        expect(await owned("X", "Los Angeles")).toBe(true);
        expect(await owned("Y", "Los Angeles")).toBe(false);
    });

    it("neither: the same artist with a different album", async () => {
        await library([{ title: "Moon Pix", artistName: "Cat Power" }]);

        expect(await owned("Cat Power", "The Greatest")).toBe(false);
    });
});

describe("another artist under the same name", () => {
    it("is told apart by real MusicBrainz ids under both rules", async () => {
        await library([{ title: "Moon Pixx", artistName: "Cat Power", artistMbid: "11111111-1111-4111-8111-111111111111" }]);

        expect(await owned("Cat Power", "Moon Pixx", "22222222-2222-4222-8222-222222222222")).toBe(false);
        expect(await owned("Cat Power", "Moon Pix", "22222222-2222-4222-8222-222222222222")).toBe(false);
        expect(await owned("Cat Power", "Moon Pix", "11111111-1111-4111-8111-111111111111")).toBe(true);
    });
});

describe("the owned names are folded once, with the index", () => {
    it("so a check folds only the asked names, however many albums are owned", async () => {
        await library(Array.from({ length: 300 }, (_, i) => ({ title: `Album ${i}`, artistName: `Artist ${i}` })));
        await owned("Nobody", "Nothing");
        const folded = jest.spyOn(normalization, "normalizeForMatching");

        await owned("Nobody", "Nothing");
        await owned("Other", "Thing");

        expect(folded.mock.calls.length).toBeLessThanOrEqual(4);
        folded.mockRestore();
    });
});
