/**
 * An album's year and decade are written three ways: getEffectiveYear (TS), effectiveYearSql with its decade helpers
 * (SQL), and getEffectiveDecadeWhereClause (Prisma). Each is checked here against one table of albums with worked-out
 * answers: display, then original, then file year; 0 and none are in no decade; negatives round down. The decade radio
 * station is the Prisma copy's caller. Real router and test database.
 */
import express from "express";
import request from "supertest";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import {
    effectiveDecadeSql,
    effectiveYearSql,
    getEffectiveDecadeWhereClause,
    getEffectiveYear,
    hasDecadeSql,
    inDecadeSql,
} from "../dateFilters";
import router from "../../routes/library/tracks";
import { mountAsServer } from "../../routes/__tests__/helpers/serverMount";

jest.setTimeout(120_000);

const P = "eyr_";

interface Row {
    display: number | null;
    original: number | null;
    year: number | null;
    /** The effective year, null when no year is set. */
    effective: number | null;
    /** The decade, null when the album is in none (no year, or year 0). */
    decade: number | null;
}
const ROWS: Row[] = [
    { display: null, original: null, year: null, effective: null, decade: null },
    { display: 1985, original: null, year: null, effective: 1985, decade: 1980 },
    { display: null, original: 1975, year: null, effective: 1975, decade: 1970 },
    { display: null, original: null, year: 1965, effective: 1965, decade: 1960 },
    { display: 1955, original: 1999, year: 2001, effective: 1955, decade: 1950 },
    { display: null, original: 1945, year: 2001, effective: 1945, decade: 1940 },
    { display: 0, original: 1995, year: 1995, effective: 0, decade: null },
    { display: null, original: 0, year: 1985, effective: 0, decade: null },
    { display: 0, original: 0, year: 0, effective: 0, decade: null },
    { display: null, original: null, year: 0, effective: 0, decade: null },
    { display: -5, original: null, year: null, effective: -5, decade: -10 },
    { display: null, original: -15, year: 1990, effective: -15, decade: -20 },
    { display: null, original: null, year: -10, effective: -10, decade: -10 },
    { display: null, original: null, year: -1, effective: -1, decade: -10 },
    { display: 5, original: null, year: null, effective: 5, decade: 0 },
    { display: null, original: 9, year: 2000, effective: 9, decade: 0 },
    { display: null, original: null, year: 10, effective: 10, decade: 10 },
    { display: 1990, original: 0, year: 0, effective: 1990, decade: 1990 },
];
const idOf = (n: number) => `${P}al_${n}`;
const trackOf = (n: number) => `${P}t_${n}`;
const DECADES = [...new Set([0, ...ROWS.flatMap((r) => (r.decade === null ? [] : [r.decade]))])];
const expectedIn = (decade: number, of = idOf) => ROWS.flatMap((r, n) => (r.decade === decade ? [of(n)] : [])).sort();

async function cleanup() {
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
}

beforeAll(async () => {
    await cleanup();
    await prisma.artist.create({ data: { id: `${P}ar`, name: "Year Artist", normalizedName: "year artist", identityKey: `${P}ak` } });
    for (const [n, r] of ROWS.entries()) {
        await prisma.album.create({
            data: {
                id: idOf(n), rgMbid: `${P}rg${n}`, artistId: `${P}ar`, identityKey: `${P}ik${n}`, title: `Year Album ${n}`,
                primaryType: "Album", displayYear: r.display, originalYear: r.original, year: r.year,
            },
        });
        await prisma.$executeRaw`
            INSERT INTO "Track" (id, "albumId", title, "trackNo", duration, "filePath", "fileModified", "fileSize", corrupt, "updatedAt")
            VALUES (${trackOf(n)}, ${idOf(n)}, ${`Year Song ${n}`}, 1, 200, ${`/tmp/${P}${n}.flac`}, now(), 1000, false, now())`;
    }
});

afterAll(cleanup);

const mine = Prisma.sql`a.id LIKE ${`${P}%`}`;

describe("an album's effective year", () => {
    it("is the same in TS and SQL for every album", async () => {
        const sql = await prisma.$queryRaw<{ id: string; year: number | null }[]>`
            SELECT a.id, ${effectiveYearSql("a")} AS year FROM "Album" a WHERE ${mine}`;
        expect(new Map(sql.map((r) => [r.id, r.year]))).toEqual(new Map(ROWS.map((r, n) => [idOf(n), r.effective])));
        for (const r of ROWS) {
            expect(getEffectiveYear({ displayYear: r.display, originalYear: r.original, year: r.year })).toBe(r.effective);
        }
    });
});

describe("an album's decade", () => {
    it("is the same in the SQL expression and predicate for every album", async () => {
        const sql = await prisma.$queryRaw<{ id: string; decade: number | null; has: boolean }[]>`
            SELECT a.id, ${effectiveDecadeSql("a")} AS decade, ${hasDecadeSql("a")} AS has FROM "Album" a WHERE ${mine}`;
        for (const row of sql) {
            const expected = ROWS[Number(row.id.slice(`${P}al_`.length))].decade;
            expect(row.has).toBe(expected !== null);
            if (expected !== null) expect(row.decade).toBe(expected);
        }
    });

    it.each(DECADES)("is the same for decade %i in SQL and in Prisma", async (decade) => {
        const sql = await prisma.$queryRaw<{ id: string }[]>`SELECT a.id FROM "Album" a WHERE ${mine} AND ${inDecadeSql("a", decade)}`;
        expect(sql.map((r) => r.id).sort()).toEqual(expectedIn(decade));
        const prismaIds = await prisma.album.findMany({
            where: { id: { startsWith: P }, ...getEffectiveDecadeWhereClause(decade) },
            select: { id: true },
        });
        expect(prismaIds.map((a) => a.id).sort()).toEqual(expectedIn(decade));
    });
});

describe("GET /radio, the decade station", () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { id: `${P}u`, username: `${P}u`, role: "user" } as typeof req.user;
        next();
    });
    mountAsServer(app, "/", router, "/api/library", { standIn: true });

    it("plays the albums of decade 0 for value 0, and no album whose year is 0 or unset", async () => {
        const res = await request(app).get("/radio").query({ type: "decade", value: "0" });
        expect(res.status).toBe(200);
        const ids = res.body.tracks.map((t: { id: string }) => t.id).sort();
        expect(ids).toEqual(expectedIn(0, trackOf));
    });
});
