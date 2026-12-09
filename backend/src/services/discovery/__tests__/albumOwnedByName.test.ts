/**
 * Discover skips an album the user owns under another id. Two rules, either one counts: the strict one (same artist
 * once folded, agreeing titles) and the fuzzy one (artist and title both 75% alike, the artist sharing its first word).
 * A longer artist or album name that merely contains the asked one is not the same album.
 */
jest.mock("../../../utils/logger", () => ({
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../lidarr", () => require("../../../routes/__tests__/helpers/discoverMocks").lidarrMock());

const mockAlbums = jest.fn();
const mockOwned = jest.fn();
const mockSuggested = jest.fn();
jest.mock("../../../utils/db", () => ({
    prisma: {
        album: { findMany: () => mockAlbums() },
        ownedAlbum: { findMany: () => mockOwned() },
        discoveryAlbum: { findMany: () => mockSuggested() },
    },
}));

import * as normalization from "../../../utils/normalization";
import { DiscoverySeeding } from "../discoverySeeding";

let seeding: DiscoverySeeding;
const owned = (artistName: string, albumTitle: string, artistMbid: string | null = null): Promise<boolean> =>
    seeding.isOwnedUnderName(artistName, albumTitle, artistMbid);

/** Library albums, and ownership records whose album row is gone (their title comes from a suggestion). */
const library = (
    albums: Array<{ title: string; artistName: string; artistMbid?: string | null }>,
    refs: Array<{ rgMbid: string; artistName: string; title: string }> = [],
) => {
    mockAlbums.mockResolvedValue(
        albums.map((a, i) => ({
            rgMbid: `rg-${i}`, title: a.title, location: "LIBRARY", artist: { name: a.artistName, mbid: a.artistMbid ?? null },
        })),
    );
    mockOwned.mockResolvedValue(refs.map((r) => ({ rgMbid: r.rgMbid, artist: { name: r.artistName, mbid: null } })));
    mockSuggested.mockResolvedValue(refs.map((r) => ({ rgMbid: r.rgMbid, albumTitle: r.title })));
};

beforeEach(() => {
    seeding = new DiscoverySeeding();
});

it("does not count another artist whose name contains the asked one", async () => {
    library([{ title: "Once in a Long, Long While...", artistName: "Low Roar" }]);

    expect(await owned("Low", "Once in a Long, Long While...")).toBe(false);
});

it("does not count an album whose title contains the asked one", async () => {
    library([{ title: "Trust Me", artistName: "Low" }]);

    expect(await owned("Low", "Trust")).toBe(false);
});

it("counts another edition of the same album", async () => {
    library([{ title: "Trust (Deluxe Edition)", artistName: "low" }]);

    expect(await owned("Low", "Trust")).toBe(true);
});

it("counts an album kept under its release-group id", async () => {
    library([], [{ rgMbid: "rg-1", artistName: "Low", title: "Trust" }]);

    expect(await owned("Low", "trust")).toBe(true);
});

describe("each rule still counts on its own", () => {
    it("fuzzy only: a title one letter off, and a leading article on the artist", async () => {
        library([{ title: "Moon Pixx", artistName: "The Beatles" }]);

        expect(await owned("Beatles", "Moon Pix")).toBe(true);
    });

    it("strict only: a title that differs only in spacing, which similarity scores as 0", async () => {
        library([{ title: "MoonPix", artistName: "Cat Power" }]);

        expect(await owned("Cat Power", "Moon Pix")).toBe(true);
    });

    it("strict only: a one-letter artist name, which the fuzzy rule never asks about", async () => {
        library([{ title: "Los Angeles", artistName: "X" }]);

        expect(await owned("X", "Los Angeles")).toBe(true);
        expect(await owned("Y", "Los Angeles")).toBe(false);
    });

    it("neither: the same artist with a different album", async () => {
        library([{ title: "Moon Pix", artistName: "Cat Power" }]);

        expect(await owned("Cat Power", "The Greatest")).toBe(false);
    });
});

describe("another artist under the same name", () => {
    it("is told apart by real MusicBrainz ids under both rules", async () => {
        library([{ title: "Moon Pixx", artistName: "Cat Power", artistMbid: "11111111-1111-4111-8111-111111111111" }]);

        expect(await owned("Cat Power", "Moon Pixx", "22222222-2222-4222-8222-222222222222")).toBe(false);
        expect(await owned("Cat Power", "Moon Pix", "22222222-2222-4222-8222-222222222222")).toBe(false);
        expect(await owned("Cat Power", "Moon Pix", "11111111-1111-4111-8111-111111111111")).toBe(true);
    });
});

describe("the owned names are folded once, with the index", () => {
    it("so a check folds only the asked names, however many albums are owned", async () => {
        library(Array.from({ length: 300 }, (_, i) => ({ title: `Album ${i}`, artistName: `Artist ${i}` })));
        await owned("Nobody", "Nothing");
        const folded = jest.spyOn(normalization, "normalizeForMatching");

        await owned("Nobody", "Nothing");
        await owned("Other", "Thing");

        expect(folded.mock.calls.length).toBeLessThanOrEqual(4);
        folded.mockRestore();
    });
});
