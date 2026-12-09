/**
 * The artist page lists MusicBrainz albums the library does not have. An album
 * already in the library, under its own id or as another edition, is not
 * offered again.
 */

jest.mock("../../../middleware/auth", () => ({
    requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("../../../utils/redis", () => ({
    redisClient: { get: jest.fn().mockResolvedValue(null), setex: jest.fn(), del: jest.fn(), disconnect: jest.fn() },
}));
// These tests are about the artist page, not Deezer: its popular-songs fallback answers "no top list" here rather
// than reaching the real service.
const mockTopTracks = jest.fn().mockResolvedValue([]);
jest.mock("../../../services/deezer", () => ({
    deezerService: { getArtistTopTracks: (...a: unknown[]) => mockTopTracks(...a) },
}));

const mockGetAllReleaseGroups = jest.fn();
jest.mock("../../../services/musicbrainz", () => ({
    musicBrainzService: {
        // The single read stops at 100 release groups; the page must not use it.
        getReleaseGroups: jest.fn().mockResolvedValue({ kind: "absent" }),
        getAllReleaseGroups: (...a: unknown[]) => mockGetAllReleaseGroups(...a),
    },
}));
jest.mock("../../../services/artwork", () => ({
    findArtistArtwork: jest.fn().mockResolvedValue(null),
    withAlbumArtwork: jest.fn(async (items: unknown[]) => items),
}));
jest.mock("../../../services/artistSimilarity", () => ({ getSimilarArtists: jest.fn().mockResolvedValue([]) }));

import express from "express";
import request from "supertest";
import artistRoutes from "../artists";
import { prisma } from "../../../utils/db";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";
import { mountAsServer } from "../../__tests__/helpers/serverMount";

const ARTIST = "disco_interpol";
const MBID = "b23e8a63-8f47-4882-b55b-df2c92ef400e";

function makeApp() {
    const app = express();
    app.use((req: any, _res, next) => {
        req.user = { id: "disco_user", role: "user" };
        next();
    });
    mountAsServer(app, "/", artistRoutes, "/api/library", { standIn: true });
    return app;
}

const releaseGroup = (id: string, title: string) => ({
    id,
    title,
    "primary-type": "Album",
    "secondary-types": [],
    "first-release-date": "2004-09-27",
});

const album = (id: string, rgMbid: string, title: string) =>
    prisma.album.create({
        data: {
            id, rgMbid, artistId: ARTIST, title, identityKey: id, sortName: title,
            primaryType: "Album", location: "LIBRARY",
            // A song it can play, so the page lists it.
            tracks: { create: { id: `${id}-t`, title: `${title} song`, trackNo: 1, duration: 100, filePath: `/tmp/${id}.flac`, fileModified: new Date(), fileSize: 1 } },
        },
    });

beforeAll(async () => {
    await prisma.artist.deleteMany({ where: { id: ARTIST } });
    await prisma.artist.create({
        data: {
            id: ARTIST, mbid: MBID, name: "Interpol", identityKey: "disco_interpol",
            sortName: "interpol", normalizedName: "disco_interpol",
        },
    });
    await album("disco_antics", "rg-local-antics", "Antics (Deluxe Edition)");
    await album("disco_maps", "rg-our-love", "Our Love to Admire");
});

afterAll(async () => {
    await prisma.album.deleteMany({ where: { artistId: ARTIST } });
    await prisma.artist.deleteMany({ where: { id: ARTIST } });
    await closeEngineConnections();
});

it("offers only albums the library has in no edition", async () => {
    mockGetAllReleaseGroups.mockResolvedValue({
        kind: "answered",
        value: [
            releaseGroup("rg-antics", "Antics"),
            releaseGroup("rg-our-love", "Our Love To Admire (2007)"),
            releaseGroup("rg-bright", "Turn on the Bright Lights"),
        ],
    });

    const res = await request(makeApp()).get(`/artists/${ARTIST}`);

    expect(res.status).toBe(200);
    const titles = res.body.albums.map((a: any) => `${a.title}|${a.source}`).sort();
    expect(titles).toEqual([
        "Antics (Deluxe Edition)|database",
        "Our Love to Admire|database",
        "Turn on the Bright Lights|musicbrainz",
    ]);
});

it("lists every MusicBrainz album past the first 100, and drops the types a discography leaves out", async () => {
    mockGetAllReleaseGroups.mockResolvedValue({
        kind: "answered",
        value: [
            ...Array.from({ length: 120 }, (_, i) => releaseGroup(`rg-many-${i}`, `Many ${i}`)),
            { ...releaseGroup("rg-demo", "Demo tape"), "secondary-types": ["Demo"] },
        ],
    });

    const res = await request(makeApp()).get(`/artists/${ARTIST}`);

    const fromMb = res.body.albums.filter((a: any) => a.source === "musicbrainz");
    expect(fromMb.map((a: any) => a.id)).toContain("rg-many-119");
    expect(fromMb.map((a: any) => a.id)).not.toContain("rg-demo");
    expect(fromMb).toHaveLength(120);
});

it("joins a popular song to the owned one whatever its apostrophes and accents", async () => {
    mockGetAllReleaseGroups.mockResolvedValue({ kind: "answered", value: [] });
    await prisma.track.create({
        data: {
            id: "disco_t_evil", albumId: "disco_antics", title: "Evil\u2019s Twin", trackNo: 1, duration: 200,
            filePath: "/tmp/disco_evil.flac", fileModified: new Date(), fileSize: 1,
        },
    });
    mockTopTracks.mockResolvedValueOnce([
        { title: "Evil's Twin", artist: "Interpol", album: "Antics", coverUrl: null, previewUrl: "https://x.invalid/p.mp3", durationMs: 200000, rank: 1 },
    ]);
    try {
        const res = await request(makeApp()).get(`/artists/${ARTIST}`).expect(200);
        expect(res.body.topTracks[0].id).toBe("disco_t_evil");
    } finally {
        await prisma.track.deleteMany({ where: { id: "disco_t_evil" } });
    }
});
