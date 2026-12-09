/**
 * The week's unavailable albums (suggestions no download found) leave the list once they turn up: a showing suggestion
 * of any week holds the release, an album with its release id exists, or an album of the same artist and title by the
 * shared name fold exists. Another edition ("Plain (Deluxe)" for "Plain") is not the album asked for. GET
 * /discover/current hides those; POST /discover/retry-unavailable deletes them instead of downloading them again. Both
 * apply the same rule. Real database and router; auth is passed through.
 */

jest.mock("../../middleware/auth", () => ({
    ...jest.requireActual("../../middleware/auth"),
    requireAuthOrToken: (_req: any, _res: any, next: any) => next(),
    requireAdmin: (_req: any, _res: any, next: any) => next(),
    requireAcquirePermission: (_req: any, _res: any, next: any) => next(),
}));

import express from "express";
import request from "supertest";
import { startOfWeek } from "date-fns";
import discoverRoutes from "../discover";
import { prisma } from "../../utils/db";
import { resolveViewWeek, WEEK_STARTS_ON } from "../../lib/discoveryWeek";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";

const MARK = "zz-unavail";
let listener: string;

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
    req.user = { id: listener, username: `${MARK}-listener`, role: "user" };
    next();
});
mountAsServer(app, "/discover", discoverRoutes, "/api/discover");

const week = () => resolveViewWeek(startOfWeek(new Date(), { weekStartsOn: WEEK_STARTS_ON }), null).weekStart;

async function cleanup() {
    await prisma.user.deleteMany({ where: { username: { startsWith: MARK } } });
    await prisma.album.deleteMany({ where: { title: { startsWith: MARK } } });
    await prisma.artist.deleteMany({ where: { OR: [{ name: { startsWith: MARK } }, { name: "!!!" }] } });
}

const unavailable = (albumMbid: string, artistName: string, albumTitle: string) =>
    prisma.unavailableAlbum.create({
        data: { userId: listener, albumMbid, artistName, albumTitle, similarity: 0.5, tier: "medium", weekStartDate: week() },
    });

/** Five unavailable albums: three that have turned up since, and two still missing. */
async function seed() {
    const artist = await prisma.artist.create({ data: { name: `${MARK} Band`, identityKey: `${MARK}-band` } });
    await prisma.album.create({
        data: { rgMbid: `${MARK}-rg-owned`, identityKey: `${MARK}-a1`, title: `${MARK} Other Title`, primaryType: "Album", artistId: artist.id },
    });
    await prisma.album.create({
        data: { rgMbid: `${MARK}-rg-plain`, identityKey: `${MARK}-a2`, title: `${MARK} Plain`, primaryType: "Album", artistId: artist.id },
    });
    await prisma.discoveryAlbum.create({
        data: { userId: listener, rgMbid: `${MARK}-rg-suggested`, artistName: `${MARK} Band`, albumTitle: `${MARK} Suggested`, weekStartDate: week() },
    });
    await unavailable(`${MARK}-rg-suggested`, `${MARK} Band`, `${MARK} Suggested`);
    await unavailable(`${MARK}-rg-owned`, `${MARK} Band`, `${MARK} Renamed`);
    await unavailable(`${MARK}-rg-deluxe`, `${MARK} Band`, `${MARK} Plain (Deluxe)`);
    await unavailable(`${MARK}-rg-same-name`, `${MARK} BAND`, `${MARK} plain`);
    await unavailable(`${MARK}-rg-missing`, `${MARK} Band`, `${MARK} Missing`);
}

beforeAll(cleanup);
afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
});

beforeEach(async () => {
    await cleanup();
    listener = (await prisma.user.create({ data: { username: `${MARK}-listener`, passwordHash: "x" } })).id;
    await seed();
});

describe("unavailable albums that have turned up", () => {
    it("GET /current lists only the albums still missing, another edition among them", async () => {
        const res = await request(app).get("/discover/current").expect(200);
        expect(res.body.unavailable.map((a: { albumId: string }) => a.albumId).sort()).toEqual([`${MARK}-rg-deluxe`, `${MARK}-rg-missing`]);
    });

    it("POST /retry-unavailable deletes the ones that turned up and downloads nothing when none is left", async () => {
        await prisma.unavailableAlbum.deleteMany({ where: { userId: listener, albumMbid: { in: [`${MARK}-rg-missing`, `${MARK}-rg-deluxe`] } } });

        const res = await request(app).post("/discover/retry-unavailable").expect(200);

        expect(res.body).toMatchObject({ success: true, queued: 0 });
        expect(await prisma.unavailableAlbum.count({ where: { userId: listener } })).toBe(0);
        expect(await prisma.downloadJob.count({ where: { userId: listener } })).toBe(0);
    });
});

describe("what the turned-up check reads", () => {
    it("reads albums of the artists the unavailable rows name, not the whole library", async () => {
        const other = await prisma.artist.create({ data: { name: `${MARK} Unrelated`, identityKey: `${MARK}-unrelated` } });
        await prisma.album.create({
            data: { rgMbid: `${MARK}-rg-other`, identityKey: `${MARK}-other`, title: `${MARK} Plain`, primaryType: "Album", artistId: other.id },
        });
        const read = jest.spyOn(prisma.album, "findMany");
        try {
            const res = await request(app).get("/discover/current").expect(200);
            expect(res.body.unavailable).toHaveLength(2);
            const band = await prisma.artist.findFirstOrThrow({ where: { name: `${MARK} Band` } });
            const byArtist = read.mock.calls.map(([args]) => args?.where?.artistId);
            expect(byArtist).toContainEqual({ in: [band.id] });
            expect(read.mock.calls.every(([args]) => args?.where !== undefined)).toBe(true);
        } finally {
            read.mockRestore();
        }
    });
});

describe("the turned-up check folds artist names as the name fold does", () => {
    it.each([
        ["an accented name", `${MARK} Sigur Rós`, `${MARK} Sigur Ros`],
        ["a name of symbols only", "!!!", "!!!"],
    ])("finds the library album under %s", async (_what, held, wanted) => {
        const artist = await prisma.artist.create({ data: { name: held, identityKey: `${MARK}-fold-${held}` } });
        await prisma.album.create({
            data: { rgMbid: `${MARK}-rg-fold`, identityKey: `${MARK}-fold`, title: `${MARK} Fold Title`, primaryType: "Album", artistId: artist.id },
        });
        await unavailable(`${MARK}-rg-fold-wanted`, wanted, `${MARK} Fold Title`);

        const res = await request(app).get("/discover/current").expect(200);
        expect(res.body.unavailable.map((a: { albumId: string }) => a.albumId)).not.toContain(`${MARK}-rg-fold-wanted`);
    });
});

describe("a suggestion from an earlier week", () => {
    it("counts an album an earlier week's kept suggestion holds as turned up, but not a deleted one", async () => {
        const earlier = new Date(week().getTime() - 7 * 24 * 60 * 60 * 1000);
        const suggest = (rgMbid: string, status: "ACTIVE" | "DELETED") =>
            prisma.discoveryAlbum.create({
                data: { userId: listener, rgMbid, artistName: `${MARK} Band`, albumTitle: rgMbid, weekStartDate: earlier, status },
            });
        await suggest(`${MARK}-rg-missing`, "ACTIVE");
        await suggest(`${MARK}-rg-deluxe`, "DELETED");

        const res = await request(app).get("/discover/current").expect(200);
        expect(res.body.unavailable.map((a: { albumId: string }) => a.albumId)).toEqual([`${MARK}-rg-deluxe`]);
    });
});

describe("a namesake's album does not mark an unavailable album as turned up", () => {
    const ARTIST = "5b11f4ce-a62d-471e-81fc-a69a8278c7da";
    const NAMESAKE = "9c9f1380-2016-4671-bd33-fe2d94d1ed44";
    const missingIds = async () =>
        (await request(app).get("/discover/current").expect(200)).body.unavailable
            .map((a: { albumId: string }) => a.albumId)
            .filter((id: string) => id.startsWith(`${MARK}-rg-ns`))
            .sort();

    /**
     * An unavailable album (artist id `wanted`) and a library album of the same name and title under artist id `held`.
     */
    async function seedNamesake(wanted: string | null, held: string | null) {
        const artist = await prisma.artist.create({ data: { name: `${MARK} Twin`, identityKey: `${MARK}-twin`, mbid: held } });
        await prisma.album.create({
            data: { rgMbid: `${MARK}-rg-ns-held`, identityKey: `${MARK}-ns`, title: `${MARK} Shared Title`, primaryType: "Album", artistId: artist.id },
        });
        await prisma.unavailableAlbum.create({
            data: {
                userId: listener,
                albumMbid: `${MARK}-rg-ns-wanted`,
                artistName: `${MARK} Twin`,
                artistMbid: wanted,
                albumTitle: `${MARK} Shared Title`,
                similarity: 0.5,
                tier: "medium",
                weekStartDate: week(),
            },
        });
    }

    it("keeps it listed as missing when the album is another artist's under another MusicBrainz id", async () => {
        await seedNamesake(ARTIST, NAMESAKE);
        expect(await missingIds()).toEqual([`${MARK}-rg-ns-wanted`]);
    });

    it.each([
        ["the same id", ARTIST, ARTIST],
        ["the unavailable row has no id", null, NAMESAKE],
        ["the unavailable row's id is a placeholder", "temp-1793617784650-0.5", NAMESAKE],
        ["the library artist has no id", ARTIST, null],
    ])("still counts it as turned up by name when %s", async (_what, wanted, held) => {
        await seedNamesake(wanted, held);
        expect(await missingIds()).toEqual([]);
    });
});

describe("an unavailable album a download is working on", () => {
    it("is left alone by a retry, even when it has turned up", async () => {
        await prisma.unavailableAlbum.deleteMany({ where: { userId: listener, albumMbid: { not: `${MARK}-rg-owned` } } });
        await prisma.downloadJob.create({
            data: { userId: listener, subject: `${MARK} Band - ${MARK} Renamed`, type: "album", status: "processing", targetMbid: `${MARK}-rg-owned` },
        });

        const res = await request(app).post("/discover/retry-unavailable").expect(200);

        expect(res.body).toMatchObject({ queued: 0, message: "The unavailable albums are already downloading" });
        expect(await prisma.unavailableAlbum.count({ where: { userId: listener } })).toBe(1);
    });
});

describe("a Discover clear that fails", () => {
    let createdSettings = false;
    beforeAll(async () => {
        if (!(await prisma.systemSettings.findUnique({ where: { id: "default" } }))) {
            await prisma.systemSettings.create({ data: { id: "default" } });
            createdSettings = true;
        }
    });
    afterAll(async () => {
        if (createdSettings) await prisma.systemSettings.deleteMany({ where: { id: "default" } });
    });

    it("tells the listener it failed without the server's own error text", async () => {
        expectLog("error");
        const refusal = jest.spyOn(prisma.discoveryAlbum, "findMany").mockRejectedValueOnce(new Error("internal detail"));
        try {
            const res = await request(app).delete("/discover/clear").expect(500);
            expect(res.body).toEqual({ error: "the clear stopped: a server error; the server log has the reason" });
        } finally {
            refusal.mockRestore();
        }
    });
});
