// Recently added lists artists by when their newest library album first arrived, as many as asked for, however many
// albums the newest artist added. Real database; the router is mounted with a user on the request as the app's auth
// would put it.

import express from "express";
import request from "supertest";
import { prisma } from "../../../utils/db";
import tracksRouter from "../tracks";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";
import { artistIdentityKey } from "../../../services/artistIdentity";
import { UNKNOWN_ARTIST, VARIOUS_ARTISTS_CANONICAL } from "../../../utils/artistNormalization";
import { mountAsServer } from "../../__tests__/helpers/serverMount";

const P = "zz-recent-added";
const app = () =>
    mountAsServer(
        express().use((req: any, _res, next) => { req.user = { id: `${P}-user`, role: "user" }; next(); }),
        "/library",
        tracksRouter,
        "/api/library",
        { standIn: true },
    );

const at = (minutesAgo: number) => new Date(Date.UTC(2031, 0, 1) - minutesAgo * 60_000);

async function album(artist: number | string, n: number, minutesAgo: number) {
    const id = `${P}-al-${artist}-${n}`;
    const artistId = typeof artist === "number" ? `${P}-ar-${artist}` : artist;
    await prisma.album.create({
        data: { id, rgMbid: `${id}-rg`, artistId, identityKey: `${id}-ik`, title: id, primaryType: "Album", location: "LIBRARY", createdAt: at(minutesAgo), lastSynced: at(minutesAgo) },
    });
    await prisma.track.create({
        data: { id: `${id}-t`, albumId: id, title: id, trackNo: 1, duration: 100, filePath: `${id}.flac`, fileModified: new Date(), fileSize: 1 },
    });
}

beforeAll(async () => {
    for (let a = 0; a < 4; a++) {
        await prisma.artist.create({ data: { id: `${P}-ar-${a}`, name: `${P} ${a}`, normalizedName: `${P} ${a}`, identityKey: `${P}-ik-${a}` } });
    }
    // Artist 0 added 25 albums most recently; artists 1-3 one each, older, newest first.
    for (let n = 0; n < 25; n++) await album(0, n, n);
    for (let a = 1; a < 4; a++) await album(a, 0, 100 + a);
});

/** The placeholder rows (Various Artists, Unknown Artist): the database's own if it has them, else made here. */
const placeholders: { id: string; made: boolean }[] = [];
async function placeholder(name: string) {
    const identityKey = artistIdentityKey(name);
    const found = await prisma.artist.findUnique({ where: { identityKey }, select: { id: true } });
    const id = found?.id ?? `${P}-ph-${placeholders.length}`;
    if (!found) await prisma.artist.create({ data: { id, name, normalizedName: name.toLowerCase(), identityKey } });
    placeholders.push({ id, made: !found });
    return id;
}

afterAll(async () => {
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { in: placeholders.filter((p) => p.made).map((p) => p.id) } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
    await closeEngineConnections();
});

const names = async (query: string) =>
    ((await request(app()).get(`/library/recently-added${query}`)).body.artists as { name: string }[]).map((a) => a.name);

it("returns as many artists as asked, newest album first, past one artist's many albums", async () => {
    expect(await names("?limit=4")).toEqual([`${P} 0`, `${P} 1`, `${P} 2`, `${P} 3`]);
});

it("a bad or negative limit falls back to a sane page", async () => {
    expect(await names("?limit=-3")).toEqual([`${P} 0`]);
    expect((await names("?limit=abc")).slice(0, 4)).toEqual([`${P} 0`, `${P} 1`, `${P} 2`, `${P} 3`]);
});

it("each artist carries its library album count", async () => {
    const res = await request(app()).get("/library/recently-added?limit=2");
    expect(res.body.artists.map((a: { albumCount: number }) => a.albumCount)).toEqual([25, 1]);
});

it("leaves out Various Artists and Unknown Artist, which name no one", async () => {
    // Compilations and untagged albums added after everything else: newest, yet not shown.
    await album(await placeholder(VARIOUS_ARTISTS_CANONICAL), 0, -10);
    await album(await placeholder(UNKNOWN_ARTIST), 0, -20);
    expect(await names("?limit=4")).toEqual([`${P} 0`, `${P} 1`, `${P} 2`, `${P} 3`]);
});

it("keeps the order albums first arrived when a rescan touches an old album", async () => {
    // What a rescan does to an album it finds again: its sync time moves to now (after every seeded time, here).
    // Its arrival time must not.
    await prisma.album.update({ where: { id: `${P}-al-3-0` }, data: { lastSynced: new Date(Date.UTC(2032, 0, 1)) } });
    expect(await names("?limit=4")).toEqual([`${P} 0`, `${P} 1`, `${P} 2`, `${P} 3`]);
});

it("shows the artist picture when the person's own picture is blank text", async () => {
    await prisma.artist.update({ where: { id: `${P}-ar-2` }, data: { userHeroUrl: "", heroUrl: "https://pictures.example/found.jpg" } });
    const res = await request(app()).get("/library/recently-added?limit=4");
    const card = (res.body.artists as { name: string; coverArt: string | null }[]).find((a) => a.name === `${P} 2`);
    expect(card?.coverArt).toBe("https://pictures.example/found.jpg");
});
