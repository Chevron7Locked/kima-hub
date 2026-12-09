/**
 * Every Subsonic reply that lists songs, byte for byte: third-party clients and the iOS app read these. Real routers
 * and the suite database; one fixture of songs that differ in every field a song reply reads (shown and file title,
 * bitrate and mime, track and disc number, size, genres, album year and cover, artist display name). Each reply is
 * pinned as its JSON text and, where the reply holds only this person's songs, as its XML text too.
 */
import express from "express";
import request from "supertest";
import { prisma } from "../../../utils/db";
import { libraryRouter } from "../library";
import { searchRouter } from "../search";
import { playbackRouter } from "../playback";
import { playlistRouter } from "../playlists";
import { starredRouter } from "../starred";
import { compatRouter } from "../compat";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";

jest.setTimeout(120_000);

const P = "zzsr16";
const WORD = `${P}word`;
const USER = `${P}-user`;
const GENRE = `${P}genre`;
const OWN_GENRE = `${P}own`;
const WHEN = new Date("2026-01-02T03:04:05.000Z");
const ARTISTS = [`${P}-ar1`, `${P}-ar2`];
const ALBUMS = [`${P}-al1`, `${P}-al2`];
const TRACKS = [1, 2, 3, 4, 5].map((n) => `${P}-t${n}`);

const app = express()
    .use((req: any, _res, next) => { req.user = { id: USER, username: USER, role: "user" }; next(); })
    .use("/", libraryRouter, searchRouter, playbackRouter, playlistRouter, starredRouter, compatRouter);

const normal = (text: string) => text.replace(/127\.0\.0\.1:\d+/g, "host").replace(/serverVersion="[^"]*"/, 'serverVersion="x"').replace(/"serverVersion":"[^"]*"/, '"serverVersion":"x"');
const askText = (view: string, f: "json" | "xml", query: Record<string, string>) =>
    request(app).get(`/${view}.view`).query({ f, ...query }).expect(200).then((r) => normal(r.text));
const both = async (view: string, query: Record<string, string> = {}) => ({
    json: await askText(view, "json", query),
    xml: await askText(view, "xml", query),
});
/** The songs of a reply that other tests' data can share, as the JSON text of the ones this fixture made. */
const ours = async (view: string, query: Record<string, string>, pick: (body: any) => any[]) => {
    const body = JSON.parse(await askText(view, "json", query))["subsonic-response"];
    return JSON.stringify(pick(body).filter((s) => String(s.id).startsWith(P)).sort((a, b) => (a.id < b.id ? -1 : 1)));
};

async function cleanup() {
    await prisma.shareLink.deleteMany({ where: { createdBy: USER } });
    await prisma.playlist.deleteMany({ where: { userId: USER } });
    await prisma.likedTrack.deleteMany({ where: { userId: USER } });
    await prisma.subsonicBookmark.deleteMany({ where: { userId: USER } });
    await prisma.playbackState.deleteMany({ where: { userId: USER } });
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.genre.deleteMany({ where: { name: OWN_GENRE } });
    await prisma.user.deleteMany({ where: { id: USER } });
}

beforeAll(async () => {
    await cleanup();
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
    await prisma.artist.create({
        data: { id: ARTISTS[0], name: `${P} Band`, displayName: `${P} Shown Band`, normalizedName: `${P} band`, identityKey: `${P}-ik1`, libraryAlbumCount: 1 },
    });
    await prisma.artist.create({
        data: { id: ARTISTS[1], name: `${P} Solo`, normalizedName: `${P} solo`, identityKey: `${P}-ik2`, libraryAlbumCount: 1, genres: [GENRE] },
    });
    await prisma.album.create({
        data: {
            id: ALBUMS[0], rgMbid: `${P}-rg1`, identityKey: ALBUMS[0], artistId: ARTISTS[0], title: `${P} album one`, displayTitle: `${P} Shown Album`,
            primaryType: "Album", location: "LIBRARY", createdAt: WHEN, year: 1999, originalYear: 1998, displayYear: 2001, genres: [GENRE],
            coverUrl: "native:covers/one.jpg?v=0123456789", userCoverUrl: "native:covers/mine.jpg?v=abcdef0123",
        },
    });
    await prisma.album.create({
        data: { id: ALBUMS[1], rgMbid: `${P}-rg2`, identityKey: ALBUMS[1], artistId: ARTISTS[1], title: `${P} album two`, primaryType: "Album", location: "LIBRARY", createdAt: WHEN },
    });
    const song = (n: number, albumId: string, extra: { trackNo: number; mime: string | null; bitrate: number | null; [k: string]: unknown }) => ({
        id: `${P}-t${n}`, albumId, title: `${WORD} song ${n}`, duration: 100 + n, filePath: `${P}-t${n}.x`, fileModified: new Date(), fileSize: 1000 * n,
        ...extra,
    });
    await prisma.track.createMany({
        data: [
            song(1, ALBUMS[0], { trackNo: 1, mime: "FLAC", bitrate: null, displayTitle: `${P} Edited Title` }),
            song(2, ALBUMS[0], { trackNo: 2, discNumber: 2, mime: "MPEG 1 Layer 3", bitrate: 320 }),
            song(3, ALBUMS[0], { trackNo: 0, mime: "WAV", bitrate: null, duration: 0 }),
            song(4, ALBUMS[1], { trackNo: 1, mime: null, bitrate: null }),
            song(5, ALBUMS[1], { trackNo: 3, mime: "audio/ogg", bitrate: 96 }),
        ],
    });
    await prisma.track.create({ data: song(6, ALBUMS[1], { trackNo: 9, mime: "FLAC", bitrate: null, missingSince: new Date() }) });
    const own = await prisma.genre.create({ data: { name: OWN_GENRE } });
    await prisma.trackGenre.create({ data: { trackId: TRACKS[3], genreId: own.id, rank: 0 } });
    for (const id of TRACKS) {
        await prisma.likedTrack.create({ data: { userId: USER, trackId: id, likedAt: WHEN } });
    }
    await prisma.playlist.create({ data: { id: `${P}-pl`, userId: USER, name: `${P} list`, createdAt: WHEN, updatedAt: WHEN } });
    for (const [i, id] of TRACKS.entries()) {
        await prisma.playlistItem.create({ data: { playlistId: `${P}-pl`, trackId: id, sort: i, rank: `a${i}` } });
    }
    await prisma.playlist.create({ data: { id: `${P}-pl2`, userId: USER, name: `${P} mixed` } });
    await prisma.playlist.create({ data: { id: `${P}-pl3`, userId: USER, name: `${P} empty` } });
    for (const [i, id] of [TRACKS[0], `${P}-t6`, TRACKS[0]].entries()) {
        await prisma.playlistItem.create({ data: { playlistId: `${P}-pl2`, trackId: id, sort: i, rank: `a${i}` } });
    }
    await prisma.subsonicBookmark.create({ data: { userId: USER, trackId: TRACKS[1], position: 7, comment: "c", created: WHEN, changed: WHEN } });
    await prisma.playbackState.create({ data: { userId: USER, playbackType: "track", trackId: TRACKS[2] } });
    await prisma.shareLink.create({ data: { token: `${P}-share`, entityType: "album", entityId: ALBUMS[0], createdBy: USER, createdAt: WHEN } });
});

afterAll(async () => {
    await cleanup();
    await closeEngineConnections();
    await prisma.$disconnect();
});

describe("song replies, byte for byte", () => {
    it("getMusicDirectory", async () => expect(await both("getMusicDirectory", { id: ALBUMS[0] })).toMatchSnapshot());
    it("getMusicDirectory of the second album", async () => expect(await both("getMusicDirectory", { id: ALBUMS[1] })).toMatchSnapshot());
    it("getAlbum", async () => expect(await both("getAlbum", { id: ALBUMS[0] })).toMatchSnapshot());
    it("getAlbum of the second album", async () => expect(await both("getAlbum", { id: ALBUMS[1] })).toMatchSnapshot());
    it.each(TRACKS)("getSong %s", async (id) => expect(await both("getSong", { id })).toMatchSnapshot());
    it("getStarred2", async () => expect(await both("getStarred2")).toMatchSnapshot());
    it("getStarred", async () => expect(await both("getStarred")).toMatchSnapshot());
    it("getPlaylist", async () => expect(await both("getPlaylist", { id: `${P}-pl` })).toMatchSnapshot());
    it("getBookmarks", async () => expect(await both("getBookmarks")).toMatchSnapshot());
    it("getShares", async () => expect(await both("getShares")).toMatchSnapshot());
    it("getPlaylists counts and sums only the songs shown, and answers 0 for an empty playlist", async () => {
        const body = JSON.parse(await askText("getPlaylists", "json", {}))["subsonic-response"];
        const mine = (id: string) => body.playlists.playlist.find((p: { id: string }) => p.id === id);
        expect(mine(`${P}-pl`)).toMatchObject({ songCount: 5, duration: 412 });
        expect(mine(`${P}-pl2`)).toMatchObject({ songCount: 2, duration: 202 });
        expect(mine(`${P}-pl3`)).toMatchObject({ songCount: 0, duration: 0 });
    });
    it("getNowPlaying", async () => {
        const text = await ours("getNowPlaying", {}, (b) => b.nowPlaying.entry ?? []);
        // The song ids are ours; the entry carries the minutes since the state was written.
        expect(text.replace(/"minutesAgo":\d+/, '"minutesAgo":0')).toMatchSnapshot();
    });
    it("search3, search2 and the old search", async () => {
        expect(await ours("search3", { query: WORD }, (b) => b.searchResult3.song ?? [])).toMatchSnapshot();
        expect(await ours("search2", { query: WORD }, (b) => b.searchResult2.song ?? [])).toMatchSnapshot();
        expect(await ours("search", { any: WORD }, (b) => b.searchResult.match ?? [])).toMatchSnapshot();
    });
    it("getSongsByGenre and getRandomSongs", async () => {
        expect(await ours("getSongsByGenre", { genre: GENRE }, (b) => b.songsByGenre.song ?? [])).toMatchSnapshot();
        expect(await ours("getSongsByGenre", { genre: OWN_GENRE }, (b) => b.songsByGenre.song ?? [])).toMatchSnapshot();
        expect(await ours("getRandomSongs", { genre: GENRE, size: "500" }, (b) => b.randomSongs.song ?? [])).toMatchSnapshot();
    });
});
