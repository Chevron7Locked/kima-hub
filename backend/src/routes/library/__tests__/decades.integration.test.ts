/**
 * GET /decades lists the library's decades with 15 or more playable songs, newest first, each with that count. An
 * album's decade comes from its display year, then its original year, then its year; a year of 0 or none puts it in no
 * decade. Real router, real test database. The seeded decades are in the 1300s-1500s and at or below 0, where no
 * other test seeds.
 */
import express from "express";
import request from "supertest";
import { prisma } from "../../../utils/db";
import router from "../tracks";
import { mountAsServer } from "../../__tests__/helpers/serverMount";

jest.setTimeout(120_000);

const P = "dec_";

function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
        req.user = { id: `${P}u`, username: `${P}u`, role: "user" } as typeof req.user;
        next();
    });
    mountAsServer(server, "/", router, "/api/library", { standIn: true });
    return server;
}

interface Songs {
    ok?: number;
    missing?: number;
    corrupt?: number;
}
interface Seed {
    location?: "LIBRARY" | "DISCOVER";
    displayYear?: number | null;
    originalYear?: number | null;
    year?: number | null;
    songs: Songs;
}

async function addAlbum(n: number, { location = "LIBRARY", displayYear, originalYear, year, songs }: Seed) {
    await prisma.artist.create({
        data: { id: `${P}ar_${n}`, name: `Decade Artist ${n}`, normalizedName: `decade artist ${n}`, identityKey: `${P}ak${n}` },
    });
    await prisma.album.create({
        data: {
            id: `${P}al_${n}`, rgMbid: `${P}rg${n}`, artistId: `${P}ar_${n}`, identityKey: `${P}ik${n}`,
            title: `Decade Album ${n}`, primaryType: "Album", location, displayYear, originalYear, year,
        },
    });
    for (const [kind, count] of Object.entries(songs)) {
        await prisma.$executeRaw`
            INSERT INTO "Track" (id, "albumId", title, "trackNo", duration, "filePath", "fileModified", "fileSize", corrupt,
                                 "missingSince", "updatedAt")
            SELECT ${`${P}t_${n}_${kind}_`} || i, ${`${P}al_${n}`}, ${`Decade Song ${n} ${kind} `} || i, 1, 200,
                   ${`/tmp/${P}${n}_${kind}_`} || i || '.flac', now(), 1000, ${kind === "corrupt"},
                   ${kind === "missing" ? new Date() : null}, now()
            FROM generate_series(1, ${count}) AS i`;
    }
}

async function cleanup() {
    await prisma.track.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.album.deleteMany({ where: { id: { startsWith: P } } });
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
}

const decadesOf = async (): Promise<{ decade: number; count: number }[]> => {
    const res = await request(app()).get("/decades");
    expect(res.status).toBe(200);
    return res.body.decades;
};

beforeAll(async () => {
    await cleanup();
    // 1310s: the display year wins over the original year and the year (10 songs), the original year wins over the
    // year (6 more).
    await addAlbum(1, { displayYear: 1315, originalYear: 1415, year: 1515, songs: { ok: 10 } });
    await addAlbum(2, { originalYear: 1312, year: 1512, songs: { ok: 6 } });
    // 1320s: 15 playable songs, the threshold; a missing, a corrupt and a Discover song do not add to it.
    await addAlbum(3, { year: 1325, songs: { ok: 15, missing: 3, corrupt: 3 } });
    await addAlbum(4, { location: "DISCOVER", year: 1327, songs: { ok: 10 } });
    // 1330s: one song short.
    await addAlbum(5, { year: 1335, songs: { ok: 14, missing: 2 } });
    // A display year of 0 puts the album in no decade, whatever its other years say.
    await addAlbum(6, { displayYear: 0, originalYear: 1345, year: 1345, songs: { ok: 20 } });
    // An original year of 0 with a real year behind it is the same: no decade.
    await addAlbum(11, { originalYear: 0, year: 1375, songs: { ok: 20 } });
    // No year at all.
    await addAlbum(7, { songs: { ok: 20 } });
    // Years below 0 round down: -5 is in -10.
    await addAlbum(8, { year: -5, songs: { ok: 15 } });
    // 1360s: two albums of one decade, the year only.
    await addAlbum(9, { year: 1361, songs: { ok: 8 } });
    await addAlbum(10, { year: 1369, songs: { ok: 9 } });
});

afterAll(cleanup);

describe("GET /decades", () => {
    it("counts each decade's playable songs from the album's effective year, newest first", async () => {
        const ours = (await decadesOf()).filter((d) => d.decade < 1600 && (d.decade <= 0 || d.decade >= 1300));
        expect(ours).toEqual([
            { decade: 1360, count: 17 },
            { decade: 1320, count: 15 },
            { decade: 1310, count: 16 },
            { decade: -10, count: 15 },
        ]);
    });

    it("lists whole decades only", async () => {
        const decades = await decadesOf();
        expect(decades.every((d) => Number.isInteger(d.decade) && d.decade % 10 === 0 && d.count >= 15)).toBe(true);
        expect(decades.map((d) => d.decade)).toEqual([...decades.map((d) => d.decade)].sort((a, b) => b - a));
    });
});
