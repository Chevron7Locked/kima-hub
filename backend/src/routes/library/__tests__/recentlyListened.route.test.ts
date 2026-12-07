// Recently listened shows the artists of the listener's newest plays, leaving out Various Artists and Unknown Artist,
// which name no one. Real database; the router is mounted with a user on the request as the app's auth would put it.

import express from "express";
import request from "supertest";
import { prisma } from "../../../utils/db";
import tracksRouter from "../tracks";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";
import { artistIdentityKey } from "../../../services/artistIdentity";
import { UNKNOWN_ARTIST, VARIOUS_ARTISTS_CANONICAL } from "../../../utils/artistNormalization";
import { mountAsServer } from "../../__tests__/helpers/serverMount";

const P = "zz-recent-listened";
const USER = `${P}-user`;
const app = () =>
    mountAsServer(
        express().use((req: any, _res, next) => { req.user = { id: USER, role: "user" }; next(); }),
        "/library",
        tracksRouter,
        "/api/library",
        { standIn: true },
    );

const at = (minutesAgo: number) => new Date(Date.UTC(2031, 0, 1) - minutesAgo * 60_000);

/** The placeholder rows: the database's own if it has them, else made here (and removed after). */
const made: string[] = [];
async function artistRow(name: string, id: string) {
    const identityKey = artistIdentityKey(name);
    const found = await prisma.artist.findUnique({ where: { identityKey }, select: { id: true } });
    if (found) return found.id;
    await prisma.artist.create({ data: { id, name, normalizedName: name.toLowerCase(), identityKey } });
    made.push(id);
    return id;
}

async function playedAlbum(artistId: string, key: string, minutesAgo: number) {
    const id = `${P}-al-${key}`;
    await prisma.album.create({
        data: { id, rgMbid: `${id}-rg`, artistId, identityKey: `${id}-ik`, title: id, primaryType: "Album", location: "LIBRARY", lastSynced: at(0) },
    });
    await prisma.track.create({
        data: { id: `${id}-t`, albumId: id, title: id, trackNo: 1, duration: 100, filePath: `${id}.flac`, fileModified: new Date(), fileSize: 1 },
    });
    await prisma.play.create({ data: { id: `${id}-p`, userId: USER, trackId: `${id}-t`, playedAt: at(minutesAgo), source: "LIBRARY" } });
}

beforeAll(async () => {
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x" } });
    const real = await artistRow(`${P} Real`, `${P}-ar-real`);
    // The compilation and the untagged album were played after the real artist's album.
    await playedAlbum(real, "real", 30);
    await playedAlbum(await artistRow(VARIOUS_ARTISTS_CANONICAL, `${P}-ar-va`), "va", 10);
    await playedAlbum(await artistRow(UNKNOWN_ARTIST, `${P}-ar-unknown`), "unknown", 20);
});

afterAll(async () => {
    await prisma.play.deleteMany({ where: { userId: USER } });
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { in: made } } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("leaves out Various Artists and Unknown Artist, which name no one", async () => {
    const res = await request(app()).get("/library/recently-listened?limit=10");
    expect(res.status).toBe(200);
    const names = (res.body.items as { type: string; name?: string }[]).filter((i) => i.type === "artist").map((i) => i.name);
    expect(names).toEqual([`${P} Real`]);
});

it("shows the artist picture when the person's own picture is blank text", async () => {
    await prisma.artist.update({ where: { id: `${P}-ar-real` }, data: { userHeroUrl: "", heroUrl: "https://pictures.example/found.jpg" } });
    const res = await request(app()).get("/library/recently-listened?limit=10");
    const card = (res.body.items as { type: string; name?: string; coverArt: string | null }[]).find((i) => i.name === `${P} Real`);
    expect(card?.coverArt).toBe("https://pictures.example/found.jpg");
});

describe("the page is full", () => {
    const BUSY = `${P}-busy`;
    const asBusy = () =>
        express()
            .use((req: any, _res, next) => { req.user = { id: BUSY, role: "user" }; next(); })
            .use("/library", tracksRouter);
    // w has one old play from before the app recorded whether a song was heard (heard = false): it is still a listen.
    const FIRST = ["x", "y", "z", "w"];

    beforeAll(async () => {
        await prisma.user.create({ data: { id: BUSY, username: BUSY, passwordHash: "x" } });
        // x was played twenty times in the last hour; y and z once each, long before.
        for (const [i, key] of FIRST.entries()) {
            const artistId = `${P}-ar-${key}`;
            await prisma.artist.create({ data: { id: artistId, name: `${P} ${key}`, normalizedName: `${P} ${key}`, identityKey: `${P}-ik-${key}` } });
            made.push(artistId);
            const albumId = `${P}-al-${key}`;
            await prisma.album.create({
                data: { id: albumId, rgMbid: `${albumId}-rg`, artistId, identityKey: `${albumId}-ik`, title: albumId, primaryType: "Album", location: "LIBRARY", lastSynced: at(0) },
            });
            await prisma.track.create({
                data: { id: `${albumId}-t`, albumId, title: albumId, trackNo: 1, duration: 100, filePath: `${albumId}.flac`, fileModified: new Date(), fileSize: 1 },
            });
            const plays = key === "x" ? 20 : 1;
            await prisma.play.createMany({
                data: Array.from({ length: plays }, (_, j) => ({
                    id: `${albumId}-p${j}`, userId: BUSY, trackId: `${albumId}-t`, source: "LIBRARY" as const, heard: key !== "w",
                    // x's plays are 3 minutes apart, so each is a listen of its own (the song is 100 s long).
                    playedAt: key === "x" ? at(10 + j * 3) : at(1000 + i * 100),
                })),
            });
        }
        // A Discover song played most recently of all is no artist card.
        const artistId = `${P}-ar-d`;
        await prisma.artist.create({ data: { id: artistId, name: `${P} d`, normalizedName: `${P} d`, identityKey: `${P}-ik-d` } });
        made.push(artistId);
        await prisma.album.create({
            data: { id: `${P}-al-d`, rgMbid: `${P}-al-d-rg`, artistId, identityKey: `${P}-al-d-ik`, title: `${P}-al-d`, primaryType: "Album", location: "DISCOVER", lastSynced: at(0) },
        });
        await prisma.track.create({
            data: { id: `${P}-al-d-t`, albumId: `${P}-al-d`, title: "d", trackNo: 1, duration: 100, filePath: `${P}-al-d.flac`, fileModified: new Date(), fileSize: 1 },
        });
        await prisma.play.create({ data: { id: `${P}-al-d-p`, userId: BUSY, trackId: `${P}-al-d-t`, playedAt: at(1), source: "LIBRARY" } });
    });

    afterAll(async () => {
        await prisma.play.deleteMany({ where: { userId: BUSY } });
        await prisma.user.deleteMany({ where: { id: BUSY } });
    });

    const artistsAsked = async (limit: number) => {
        const res = await request(asBusy()).get(`/library/recently-listened?limit=${limit}`);
        expect(res.status).toBe(200);
        return (res.body.items as { type: string; name?: string }[]).filter((i) => i.type === "artist").map((i) => i.name);
    };

    it("holds as many artists as asked for when that many were listened to, however often one was", async () => {
        // The newest nine plays are all the busy artist's.
        expect(await artistsAsked(3)).toEqual([`${P} x`, `${P} y`, `${P} z`]);
    });

    it("counts a play that predates the heard flag as a listen", async () => {
        expect(await artistsAsked(4)).toEqual([`${P} x`, `${P} y`, `${P} z`, `${P} w`]);
    });

    it("keeps the most recent listen first and stops at the limit", async () => {
        expect(await artistsAsked(2)).toEqual([`${P} x`, `${P} y`]);
    });

    it("gives no card for a song that lives in Discover", async () => {
        expect(await artistsAsked(10)).not.toContain(`${P} d`);
    });
});

describe("an audiobook in progress", () => {
    const LISTENER = `${P}-booklistener`;
    const BOOK = `${P}-book`;
    const GONE = `${P}-bookgone`;
    const asListener = () =>
        express()
            .use((req: any, _res, next) => { req.user = { id: LISTENER, role: "user" }; next(); })
            .use("/library", tracksRouter);

    beforeAll(async () => {
        await prisma.user.create({ data: { id: LISTENER, username: LISTENER, passwordHash: "x" } });
        await prisma.audiobook.create({
            data: { id: BOOK, title: "Book", audioUrl: "https://abs.invalid/b", coverUrl: "items/b/cover", coverVersion: "9f8e7d6c5b" },
        });
        for (const id of [BOOK, GONE]) {
            await prisma.audiobookProgress.create({
                data: { userId: LISTENER, audiobookshelfId: id, title: id, coverUrl: "items/b/cover", currentTime: 60, duration: 600 },
            });
        }
    });

    afterAll(async () => {
        await prisma.audiobookProgress.deleteMany({ where: { userId: LISTENER } });
        await prisma.audiobook.deleteMany({ where: { id: BOOK } });
        await prisma.user.deleteMany({ where: { id: LISTENER } });
    });

    const cards = async () => {
        const res = await request(asListener()).get("/library/recently-listened?limit=10");
        expect(res.status).toBe(200);
        return res.body.items as { type: string; id: string; coverArt: string | null }[];
    };

    it("shows the book's cover by its versioned address", async () => {
        const card = (await cards()).find((c) => c.id === BOOK);
        expect(card?.coverArt).toBe(`/audiobooks/${BOOK}/cover/9f8e7d6c5b`);
    });

    it("has no cover for a book that has left the library, as continue listening has none", async () => {
        const card = (await cards()).find((c) => c.id === GONE);
        expect(card).toBeDefined();
        expect(card?.coverArt).toBeNull();
    });
});

describe("a podcast card's percent", () => {
    const POD = `${P}-pod-user`;
    const asPod = () =>
        express()
            .use((req: any, _res, next) => { req.user = { id: POD, role: "user" }; next(); })
            .use("/library", tracksRouter);
    const SHOWS = ["a", "b", "c", "d"].map((k) => `${P}-show-${k}`);

    beforeAll(async () => {
        await prisma.user.create({ data: { id: POD, username: POD, passwordHash: "x" } });
        // a: no stored length, a 600 s episode. b: stored 300 wins over the episode's 600. c: no length anywhere.
        // d: no stored length, a position past the episode's end.
        const rows: [string, number, number, number][] = [["a", 150, 0, 600], ["b", 150, 300, 600], ["c", 150, 0, 0], ["d", 800, 0, 700]];
        for (const [i, [key, currentTime, duration, episodeLength]] of rows.entries()) {
            const id = `${P}-show-${key}`;
            await prisma.podcast.create({
                data: {
                    id, feedUrl: `https://f.invalid/${id}`, title: id,
                    episodes: { create: [{ id: `${id}-ep`, guid: id, title: id, audioUrl: `https://a.invalid/${id}.mp3`, duration: episodeLength, publishedAt: at(0) }] },
                },
            });
            await prisma.podcastProgress.create({ data: { userId: POD, episodeId: `${id}-ep`, currentTime, duration, lastPlayedAt: at(i) } });
        }
    });

    afterAll(async () => {
        await prisma.podcast.deleteMany({ where: { id: { in: SHOWS } } });
        await prisma.user.deleteMany({ where: { id: POD } });
    });

    it("uses the stored length, else the episode's, else 0, and never passes 100", async () => {
        const res = await request(asPod()).get("/library/recently-listened?limit=12");
        expect(res.status).toBe(200);
        const percent = (show: string) => (res.body.items as { id: string; progress: number }[]).find((c) => c.id === `${P}-show-${show}`)?.progress;
        expect(["a", "b", "c", "d"].map(percent)).toEqual([25, 50, 0, 100]);
    });
});
