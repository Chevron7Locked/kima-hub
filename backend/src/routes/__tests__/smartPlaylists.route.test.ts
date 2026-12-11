/**
 * Smart playlist routes on the real router, database and tokens: owner-only CRUD with 401, 403 and
 * 404 where they belong, the preview of unsaved rules, and the evaluated items with paging, sorting
 * and the limit. One person's plays and likes decide only their own answers, and a play recorded
 * through the plays route re-keys their cached items at once.
 */

import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import smartPlaylistsRoutes from "../smartPlaylists";
import playsRoutes from "../plays";
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { mountAsServer } from "./helpers/serverMount";

const MARK = "zz-smart-routes";
const app = mountAsServer(express().use(express.json()), "/smart-playlists", smartPlaylistsRoutes, "/api/smart-playlists");
mountAsServer(app, "/plays", playsRoutes, "/api/plays");

const as = (userId: string) =>
    `Bearer ${jwt.sign({ userId, username: userId, role: "user", tokenVersion: 0 }, process.env.JWT_SECRET!, { expiresIn: "1h" })}`;

let owner: string;
let other: string;
const ids: Record<string, string> = {};

const group = (children: unknown[], match: "all" | "any" = "all") => ({ kind: "group", match, children });
const rule = (field: string, op: string, value?: unknown) => ({ kind: "rule", field, op, ...(value === undefined ? {} : { value }) });
const allSongs = { version: 1, root: group([rule("duration", "greater", 0)]) };
const byTitle = (title: string) => ({ version: 1, root: group([rule("title", "is", `${MARK} ${title}`)]) });

async function cleanup() {
    await prisma.smartPlaylist.deleteMany({ where: { name: { startsWith: MARK } } });
    await prisma.user.deleteMany({ where: { username: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { name: { startsWith: MARK } } });
}

beforeAll(async () => {
    await cleanup();
    owner = (await prisma.user.create({ data: { username: `${MARK}-owner`, passwordHash: "x" } })).id;
    other = (await prisma.user.create({ data: { username: `${MARK}-other`, passwordHash: "x" } })).id;
    const artist = await prisma.artist.create({ data: { name: `${MARK} Artist`, identityKey: `${MARK}-artist` } });
    const album = await prisma.album.create({
        data: {
            rgMbid: `${MARK}-rg`,
            identityKey: `${MARK}-album`,
            primaryType: "Album",
            title: `${MARK} Album`,
            artistId: artist.id,
            year: 2001,
            genres: [`${MARK} Rock`],
            location: "LIBRARY",
        },
    });
    for (const [name, title, duration] of [
        ["s1", "Alpha Song", 300],
        ["s2", "Beta Song", 200],
        ["s3", "Gamma Song", 100],
    ] as const) {
        ids[name] = (
            await prisma.track.create({
                data: {
                    title: `${MARK} ${title}`,
                    albumId: album.id,
                    trackNo: Object.keys(ids).length + 1,
                    duration,
                    filePath: `/${MARK}/${name}.flac`,
                    fileModified: new Date(),
                    fileSize: 1,
                },
            })
        ).id;
    }
});

afterAll(async () => {
    await cleanup();
    await closeEngineConnections();
});

const create = (body: object, userId = owner) => request(app).post("/smart-playlists").set("Authorization", as(userId)).send(body);
const itemsOf = (id: string, query = "", userId = owner) =>
    request(app).get(`/smart-playlists/${id}/items${query}`).set("Authorization", as(userId));
const names = (body: { tracks: Array<{ title: string }> }) => body.tracks.map((t) => t.title.replace(`${MARK} `, ""));

describe("the signed-in check", () => {
    it("answers 401 to a request with no token, before any route runs", async () => {
        for (const res of [
            await request(app).get("/smart-playlists"),
            await request(app).post("/smart-playlists").send({}),
            await request(app).get("/smart-playlists/anything/items"),
        ]) {
            expect(res.status).toBe(401);
            expect(res.body).toEqual({ error: "Not authenticated" });
        }
    });
});

describe("create, read, update, delete", () => {
    let id: string;

    it("creates one, owned by the caller, and answers the whole spec back", async () => {
        const res = await create({
            name: `${MARK} One`,
            description: "kept",
            rules: byTitle("Alpha Song"),
            sortField: "title",
            sortDir: "asc",
            limit: 50,
        });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            name: `${MARK} One`,
            description: "kept",
            rules: byTitle("Alpha Song"),
            sortField: "title",
            sortDir: "asc",
            limit: 50,
        });
        // The stored rules are the validated tree with its kind tags; the owner's id never comes back with it.
        expect(res.body.rules.root.kind).toBe("group");
        expect(res.body.rules.root.children[0].kind).toBe("rule");
        expect(res.body.userId).toBeUndefined();
        expect(new Date(res.body.createdAt).getTime()).toBeGreaterThan(0);
        id = res.body.id;
    });

    it("takes absent or null spec parts as the defaults, and a null limit as no cap", async () => {
        const made = (await create({ name: `${MARK} Defaults`, rules: allSongs, sortField: null, sortDir: null, limit: null })).body;
        expect(made).toMatchObject({ sortField: "title", sortDir: "asc", limit: null });
        await request(app).delete(`/smart-playlists/${made.id}`).set("Authorization", as(owner));
    });

    it("takes a limit above 500 and keeps it", async () => {
        const made = await create({ name: `${MARK} Big`, rules: allSongs, sortField: "title", sortDir: "asc", limit: 1200 });
        expect(made.status).toBe(200);
        expect(made.body.limit).toBe(1200);
        await request(app).delete(`/smart-playlists/${made.body.id}`).set("Authorization", as(owner));
    });

    it("lists the caller's own and nobody else's", async () => {
        await create({ name: `${MARK} Other`, rules: allSongs, sortField: "title", sortDir: "asc", limit: 10 }, other);
        const mine = await request(app).get("/smart-playlists").set("Authorization", as(owner));
        const theirs = await request(app).get("/smart-playlists").set("Authorization", as(other));
        expect(mine.body.map((p: { name: string }) => p.name)).toContain(`${MARK} One`);
        expect(mine.body.every((p: { name: string }) => p.name !== `${MARK} Other`)).toBe(true);
        expect(theirs.body.map((p: { name: string }) => p.name)).toContain(`${MARK} Other`);
    });

    it("reads one by id, 404 for no such id and 403 for someone else's", async () => {
        const mine = await request(app).get(`/smart-playlists/${id}`).set("Authorization", as(owner));
        expect(mine.status).toBe(200);
        expect(mine.body.id).toBe(id);

        const missing = await request(app).get("/smart-playlists/zz-no-such-id").set("Authorization", as(owner));
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual({ error: "Smart playlist not found" });

        const theirs = await request(app).get(`/smart-playlists/${id}`).set("Authorization", as(other));
        expect(theirs.status).toBe(403);
        expect(theirs.body).toEqual({ error: "Access denied" });
    });

    it("patches what changed and nothing else; a null sort takes its default and a null limit is no cap", async () => {
        const res = await request(app)
            .patch(`/smart-playlists/${id}`)
            .set("Authorization", as(owner))
            .send({ rules: byTitle("Beta Song"), sortDir: "desc", limit: 5 });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            name: `${MARK} One`,
            description: "kept",
            rules: byTitle("Beta Song"),
            sortField: "title",
            sortDir: "desc",
            limit: 5,
        });

        const cleared = await request(app)
            .patch(`/smart-playlists/${id}`)
            .set("Authorization", as(owner))
            .send({ limit: null, sortDir: null });
        expect(cleared.body).toMatchObject({ sortDir: "asc", limit: null });
    });

    it("refuses an invalid rule tree as 400 invalid rules, and a body that does not parse as 400 invalid request", async () => {
        const badRules = await create({
            name: `${MARK} Bad`,
            rules: { version: 1, root: group([rule("trackId", "is", "x")]) },
            sortField: "title",
            sortDir: "asc",
            limit: 10,
        });
        expect(badRules.status).toBe(400);
        expect(badRules.body).toEqual({ error: "Invalid rules" });

        const patched = await request(app)
            .patch(`/smart-playlists/${id}`)
            .set("Authorization", as(owner))
            .send({ rules: { version: 2, root: group([rule("title", "is", "x")]) } });
        expect(patched.status).toBe(400);
        expect(patched.body).toEqual({ error: "Invalid rules" });

        // A limit must be a whole number of at least 1 and storable: the column's integer range is the bound.
        for (const limit of [0, -5, 2.5, 2147483648]) {
            const badLimit = await create({ name: `${MARK} Bad`, rules: allSongs, sortField: "title", sortDir: "asc", limit });
            expect(badLimit.status).toBe(400);
            expect(badLimit.body).toEqual({ error: "Invalid request" });
        }

        const badSort = await create({ name: `${MARK} Bad`, rules: allSongs, sortField: "filePath", sortDir: "sideways", limit: 10 });
        expect(badSort.status).toBe(400);
        expect(badSort.body).toEqual({ error: "Invalid request" });
    });

    it("deletes its own only: 403 on someone else's, and gone for the owner afterwards", async () => {
        const refused = await request(app).delete(`/smart-playlists/${id}`).set("Authorization", as(other));
        expect(refused.status).toBe(403);

        const res = await request(app).delete(`/smart-playlists/${id}`).set("Authorization", as(owner));
        expect(res.status).toBe(200);
        expect((await request(app).get(`/smart-playlists/${id}`).set("Authorization", as(owner))).status).toBe(404);
    });
});

describe("preview", () => {
    const preview = (body: object) => request(app).post("/smart-playlists/preview").set("Authorization", as(owner)).send(body);

    it("evaluates rules nobody saved, in a window of the result the body's limit caps", async () => {
        const res = await preview({ rules: allSongs, sortField: "title", sortDir: "asc", limit: 500, offset: 0 });
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(3);
        expect(res.body.offset).toBe(0);
        // The answer's limit is the window the page draws, never the result cap.
        expect(res.body.limit).toBe(50);
        expect(names(res.body)).toEqual(["Alpha Song", "Beta Song", "Gamma Song"]);

        // The limit caps the result and the offset walks the window.
        const capped = await preview({ rules: allSongs, sortField: "title", sortDir: "asc", limit: 2, offset: 0 });
        expect(names(capped.body)).toEqual(["Alpha Song", "Beta Song"]);
        expect(capped.body.total).toBe(2);
        const stepped = await preview({ rules: allSongs, sortField: "title", sortDir: "asc", limit: 2, offset: 1 });
        expect(names(stepped.body)).toEqual(["Beta Song"]);
        expect(stepped.body.total).toBe(2);

        // The caller sizes the window, and the answer reports that size with the whole result as total.
        const windowed = await preview({ rules: allSongs, sortField: "title", sortDir: "asc", limit: 500, offset: 0, pageSize: 2 });
        expect(names(windowed.body)).toEqual(["Alpha Song", "Beta Song"]);
        expect(windowed.body.limit).toBe(2);
        expect(windowed.body.total).toBe(3);

        // A null limit keeps every match; the same holds for one left out.
        const open = await preview({ rules: allSongs, sortField: "title", sortDir: "asc", limit: null, offset: 0 });
        expect(open.body.total).toBe(3);
        expect(names(open.body)).toEqual(["Alpha Song", "Beta Song", "Gamma Song"]);
        const bare = await preview({ rules: allSongs, sortField: "title", sortDir: "asc" });
        expect(bare.body.total).toBe(3);

        // Each track is the bare track row the playlists API sends, not a playlist entry.
        const track = res.body.tracks[0];
        expect(track.id).toBe(ids.s1);
        expect(track.type).toBeUndefined();
        expect(track.track).toBeUndefined();
        expect(track.album.artist).toEqual({ id: expect.any(String), name: `${MARK} Artist` });
        expect(track.album.coverArt).toBeNull();
    });

    it("refuses an invalid tree as 400 invalid rules", async () => {
        const res = await preview({
            rules: { version: 1, root: group([rule("mood", "contains", "happy")]) },
            sortField: "title",
            sortDir: "asc",
            limit: 10,
        });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "Invalid rules" });
    });
});

describe("items", () => {
    let id: string;

    beforeAll(async () => {
        id = (await create({ name: `${MARK} Items`, rules: allSongs, sortField: "title", sortDir: "asc", limit: 500 })).body.id;
    });

    it("pages the evaluated result, in sort order, with the whole size as total", async () => {
        const first = await itemsOf(id, "?offset=0&limit=2");
        expect(first.status).toBe(200);
        expect(names(first.body)).toEqual(["Alpha Song", "Beta Song"]);
        expect(first.body.total).toBe(3);
        expect(first.body.offset).toBe(0);
        expect(first.body.limit).toBe(2);

        const second = await itemsOf(id, "?offset=2&limit=2");
        expect(names(second.body)).toEqual(["Gamma Song"]);
        expect(second.body.total).toBe(3);

        const past = await itemsOf(id, "?offset=9&limit=2");
        expect(past.body.tracks).toEqual([]);
        expect(past.body.total).toBe(3);

        // One page's window is bounded like any library page (paging.ts), not at the old 500.
        const wide = await itemsOf(id, "?offset=0&limit=600");
        expect(wide.body.limit).toBe(600);
    });

    it("sorts descending when the spec says so", async () => {
        const res = await request(app)
            .patch(`/smart-playlists/${id}`)
            .set("Authorization", as(owner))
            .send({ sortDir: "desc" });
        expect(res.status).toBe(200);
        expect(names((await itemsOf(id)).body)).toEqual(["Gamma Song", "Beta Song", "Alpha Song"]);
        await request(app).patch(`/smart-playlists/${id}`).set("Authorization", as(owner)).send({ sortDir: "asc" });
    });

    it("keeps only the spec's limit, after the sort", async () => {
        const res = await request(app)
            .patch(`/smart-playlists/${id}`)
            .set("Authorization", as(owner))
            .send({ limit: 2 });
        expect(res.body.limit).toBe(2);
        const body = (await itemsOf(id)).body;
        expect(names(body)).toEqual(["Alpha Song", "Beta Song"]);
        // The limit is the result's size, so the page sees nothing past it.
        expect(body.total).toBe(2);
    });

    it("refuses someone else's items with 403 and a missing one with 404", async () => {
        expect((await itemsOf(id, "", other)).status).toBe(403);
        expect((await itemsOf("zz-no-such-id")).status).toBe(404);
    });
});

describe("one person's answers", () => {
    it("reads only the caller's likes and plays, and re-keys after a play is recorded", async () => {
        const liked = { version: 1, root: group([rule("liked", "is", true)]) };
        const ownerPlaylist = (await create({ name: `${MARK} Liked`, rules: liked, sortField: "title", sortDir: "asc", limit: 100 })).body.id;
        const otherPlaylist = (await create({ name: `${MARK} Liked`, rules: liked, sortField: "title", sortDir: "asc", limit: 100 }, other)).body.id;

        await prisma.likedTrack.create({ data: { userId: owner, trackId: ids.s1 } });
        await prisma.likedTrack.create({ data: { userId: other, trackId: ids.s2 } });

        expect(names((await itemsOf(ownerPlaylist)).body)).toEqual(["Alpha Song"]);
        expect(names((await itemsOf(otherPlaylist, "", other)).body)).toEqual(["Beta Song"]);

        // A play of Gamma Song through the plays route: the taste counter it bumps makes the owner's
        // cached items compute again instead of serving the answer from before the play.
        const played = { version: 1, root: group([rule("playCount", "greater", 0)]) };
        const playsPlaylist = (await create({ name: `${MARK} Played`, rules: played, sortField: "title", sortDir: "asc", limit: 100 })).body.id;
        expect((await itemsOf(playsPlaylist)).body.total).toBe(0);

        const res = await request(app).post("/plays").set("Authorization", as(owner)).send({ trackId: ids.s3, secondsListened: 60 });
        expect(res.status).toBe(200);
        expect(res.body.recorded).toBe(true);

        expect(names((await itemsOf(playsPlaylist)).body)).toEqual(["Gamma Song"]);
        // The same rules read for the other person still hold nothing: the play was the owner's.
        const theirs = { version: 1, root: group([rule("playCount", "greater", 0)]) };
        const otherPlays = (await create({ name: `${MARK} Played`, rules: theirs, sortField: "title", sortDir: "asc", limit: 100 }, other)).body.id;
        expect((await itemsOf(otherPlays, "", other)).body.total).toBe(0);
    });
});

describe("the cache", () => {
    it("keeps evaluated ids per owner and playlist, and drops a playlist's keys on delete", async () => {
        const id = (await create({ name: `${MARK} Cached`, rules: allSongs, sortField: "title", sortDir: "asc", limit: 100 })).body.id;
        expect((await itemsOf(id)).body.total).toBe(3);

        const keys = await redisClient.keys(`smart-playlists:ids:${owner}:${id}:*`);
        expect(keys.length).toBe(1);
        expect(keys[0]).toContain(`smart-playlists:ids:${owner}:${id}:`);

        // A changed rule tree is a changed hash, so the old key is not the answer's key anymore.
        await request(app).patch(`/smart-playlists/${id}`).set("Authorization", as(owner)).send({ rules: byTitle("Alpha Song") });
        expect((await itemsOf(id)).body.total).toBe(1);
        expect((await redisClient.keys(`smart-playlists:ids:${owner}:${id}:*`)).length).toBe(2);

        await request(app).delete(`/smart-playlists/${id}`).set("Authorization", as(owner));
        expect(await redisClient.keys(`smart-playlists:ids:${owner}:${id}:*`)).toEqual([]);
    });
});
