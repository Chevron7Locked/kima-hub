/**
 * The play-tracks endpoint answers one tap: the ordered queue for an artist's
 * Play All. The order is the canonical rule clients consume as-given — albums
 * by effective year (displayYear ?? year, missing last) descending, title
 * ascending, tracks by disc then number — and the payload stays lean: no
 * audioFeatures, no MusicBrainz preview rows, no discography. Real database,
 * real router; auth is injected as the parent router would.
 */

import express from "express";
import request from "supertest";
import { prisma } from "../../../utils/db";
import artistRoutes from "../artists";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";
import { artistIdentityKey } from "../../../services/artistIdentity";
import { mountAsServer } from "../../__tests__/helpers/serverMount";

const P = "zz-playtracks";

function makeApp() {
    const app = express();
    app.use((req: any, _res, next) => {
        req.user = { id: "test-user", username: "tester", role: "user" };
        next();
    });
    mountAsServer(app, "/", artistRoutes, "/api/library", { standIn: true });
    return app;
}

const app = makeApp();

async function makeAlbum(id: string, title: string, opts: {
    year?: number | null;
    displayYear?: number | null;
    location?: "LIBRARY" | "DISCOVER";
}) {
    return prisma.album.create({
        data: {
            id,
            rgMbid: `${id}-rg`,
            identityKey: id,
            title,
            artistId: `${P}art`,
            primaryType: "Album",
            location: opts.location ?? "LIBRARY",
            year: opts.year ?? null,
            displayYear: opts.displayYear ?? null,
        },
    });
}

async function makeTrack(albumId: string, no: number, opts: { disc?: number | null; title?: string } = {}) {
    return prisma.track.create({
        data: {
            id: `${albumId}-t${no}`,
            albumId,
            title: opts.title ?? `Track ${no}`,
            trackNo: no,
            discNumber: opts.disc ?? null,
            duration: 100 + no,
            filePath: `/tmp/${albumId}-${no}.flac`,
            fileModified: new Date(),
            fileSize: 1000,
        },
    });
}

async function cleanup() {
    await prisma.track.deleteMany({ where: { id: { startsWith: `${P}` } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: `${P}` } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: `${P}` } } });
}

const ARTIST_MBID = "6b4a1a3e-2c9b-4f5e-9d7a-1f2e3d4c5b6a";

beforeAll(async () => {
    await cleanup();
    await prisma.artist.create({
        data: { id: `${P}art`, name: "Play Tracks Artist", identityKey: artistIdentityKey("Play Tracks Artist"), mbid: ARTIST_MBID },
    });
    // Newest by effective year (displayYear wins over year).
    await makeAlbum(`${P}alb-newest`, "Zea", { year: 2010, displayYear: 2024 });
    await makeTrack(`${P}alb-newest`, 1);
    await makeTrack(`${P}alb-newest`, 2);
    // Same effective year as the next album: title ascending breaks the tie.
    await makeAlbum(`${P}alb-tie-b`, "Beta", { year: 2018 });
    await makeAlbum(`${P}alb-tie-a`, "Alpha", { year: 2018 });
    await makeTrack(`${P}alb-tie-a`, 1);
    await makeTrack(`${P}alb-tie-b`, 1);
    // Multi-disc: disc order before track number.
    await makeAlbum(`${P}alb-disc`, "Gamma", { year: 2015 });
    await makeTrack(`${P}alb-disc`, 4, { disc: 2, title: "Disc 2 first" });
    await makeTrack(`${P}alb-disc`, 5, { disc: 2 });
    await makeTrack(`${P}alb-disc`, 1, { disc: 1 });
    await makeTrack(`${P}alb-disc`, 3, { disc: 1 });
    // No year at all: sorts last.
    await makeAlbum(`${P}alb-nodate`, "Delta", {});
    await makeTrack(`${P}alb-nodate`, 1);
    // An album kept from Discover: it may be a pending or failed download, so it stays out of the queue.
    await makeAlbum(`${P}alb-disco`, "Epsilon", { year: 2020, location: "DISCOVER" });
    await makeTrack(`${P}alb-disco`, 1);
});

afterAll(async () => {
    await cleanup();
    await closeEngineConnections();
});

describe("GET /library/artists/:id/play-tracks", () => {
    it("returns the queue in canonical order", async () => {
        const res = await request(app).get(`/artists/${P}art/play-tracks`);
        expect(res.status).toBe(200);
        expect(res.body.tracks.map((t: any) => t.id)).toEqual([
            // 2024 first (displayYear wins over year 2010)
            `${P}alb-newest-t1`, `${P}alb-newest-t2`,
            // 2018 tie: Alpha before Beta by title
            `${P}alb-tie-a-t1`, `${P}alb-tie-b-t1`,
            // 2015: disc 1 before disc 2
            `${P}alb-disc-t1`, `${P}alb-disc-t3`, `${P}alb-disc-t4`, `${P}alb-disc-t5`,
            // no year: last
            `${P}alb-nodate-t1`,
        ]);
        // A DISCOVER album may be a pending or failed download with no file to stream.
        expect(res.body.tracks.map((t: any) => t.id)).not.toContain(`${P}alb-disco-t1`);
    });

    it("ships only the fields a player reads", async () => {
        const res = await request(app).get(`/artists/${P}art/play-tracks`);
        const track = res.body.tracks[0];
        expect(Object.keys(track).sort()).toEqual([
            "album", "artist", "discNumber", "displayTitle", "displayTrackNo", "duration", "id", "title", "trackNo",
        ]);
        expect(Object.keys(track.album).sort()).toEqual(["coverArt", "id", "title"]);
        expect(Object.keys(track.artist).sort()).toEqual(["id", "name"]);
        expect(res.body.artist).toEqual({ id: `${P}art`, name: "Play Tracks Artist" });
        // The artist page's heavy fields are left out.
        expect(track.audioFeatures).toBeUndefined();
        expect(track.bpm).toBeUndefined();
        expect(track.embedding).toBeUndefined();
    });

    it("carries the listener's edited title and track number, null when there is none", async () => {
        await prisma.track.update({
            where: { id: `${P}alb-newest-t2` },
            data: { displayTitle: "Edited two", displayTrackNo: 7 },
        });
        try {
            const res = await request(app).get(`/artists/${P}art/play-tracks`);
            const byId = new Map(res.body.tracks.map((t: any) => [t.id, t as any]));
            expect(byId.get(`${P}alb-newest-t2`)).toMatchObject({ displayTitle: "Edited two", displayTrackNo: 7 });
            expect(byId.get(`${P}alb-newest-t1`)).toMatchObject({ displayTitle: null, displayTrackNo: null });
        } finally {
            await prisma.track.update({
                where: { id: `${P}alb-newest-t2` },
                data: { displayTitle: null, displayTrackNo: null },
            });
        }
    });

    it("orders albums of one year and title, and songs of one disc and number, by id", async () => {
        // Created in reverse id order, so only the tie-break can put them right.
        for (const key of ["b", "a"]) {
            await makeAlbum(`${P}alb-twin-${key}`, "Twin", { year: 2001 });
            for (const sid of ["y", "x"]) {
                await prisma.track.create({
                    data: {
                        id: `${P}alb-twin-${key}-${sid}`, albumId: `${P}alb-twin-${key}`, title: "Same", trackNo: 1,
                        duration: 1, filePath: `/tmp/${P}-twin-${key}-${sid}.flac`, fileModified: new Date(), fileSize: 1,
                    },
                });
            }
        }
        try {
            const res = await request(app).get(`/artists/${P}art/play-tracks`);
            const ids = res.body.tracks.filter((t: any) => t.album.id.startsWith(`${P}alb-twin-`)).map((t: any) => t.id);
            expect(ids).toEqual([
                `${P}alb-twin-a-x`, `${P}alb-twin-a-y`, `${P}alb-twin-b-x`, `${P}alb-twin-b-y`,
            ]);
        } finally {
            await prisma.track.deleteMany({ where: { albumId: { startsWith: `${P}alb-twin-` } } });
            await prisma.album.deleteMany({ where: { id: { startsWith: `${P}alb-twin-` } } });
        }
    });

    it("sorts an untagged disc with disc one", async () => {
        await makeAlbum(`${P}alb-mixed`, "Mixed", { year: 2019 });
        await makeTrack(`${P}alb-mixed`, 3, { disc: 1, title: "D1 T3" });
        await makeTrack(`${P}alb-mixed`, 2, { disc: null, title: "untagged" });
        await makeTrack(`${P}alb-mixed`, 1, { disc: 2, title: "D2 T1" });
        try {
            const res = await request(app).get(`/artists/${P}art/play-tracks`);
            const ids = res.body.tracks
                .filter((t: any) => t.album.id === `${P}alb-mixed`)
                .map((t: any) => t.id);
            expect(ids).toEqual([
                `${P}alb-mixed-t2`, // untagged disc counts as disc 1
                `${P}alb-mixed-t3`, // disc 1, track 3
                `${P}alb-mixed-t1`, // disc 2
            ]);
        } finally {
            await prisma.track.deleteMany({ where: { albumId: `${P}alb-mixed` } });
            await prisma.album.deleteMany({ where: { id: `${P}alb-mixed` } });
        }
    });

    it("finds the artist by id, by name in any case and by MusicBrainz id, like the page route does", async () => {
        const byId = await request(app).get(`/artists/${P}art/play-tracks`);
        expect(byId.status).toBe(200);
        expect(byId.body.tracks.length).toBeGreaterThan(0);
        for (const ref of ["Play Tracks Artist", "play tracks artist", ARTIST_MBID]) {
            const res = await request(app).get(`/artists/${encodeURIComponent(ref)}/play-tracks`);
            expect(res.status).toBe(200);
            expect(res.body).toEqual(byId.body);
        }
    });

    it("404s for an unknown artist", async () => {
        const res = await request(app).get("/artists/zz-playtracks-nobody/play-tracks");
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "Artist not found" });
    });
});
