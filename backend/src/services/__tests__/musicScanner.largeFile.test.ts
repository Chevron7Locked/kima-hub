/**
 * A song file over 2 GiB is filed with its whole size, and a scan that finds it unchanged leaves it alone. Real
 * scanner, a sparse file in a temp folder (no disk used) and the test database; stand-in tags.
 */

jest.mock("../../utils/logger", () => require("./helpers/scannerMocks").loggerMock());
jest.mock("../../services/featureDetection", () => require("./helpers/scannerMocks").featureDetectionMock());
jest.mock("../../services/acoustidService", () => require("./helpers/scannerMocks").acoustidServiceMock());
jest.mock("../../services/fpcalc", () => require("./helpers/scannerMocks").fpcalcMock());
jest.mock("../../services/coverArtExtractor", () => require("./helpers/scannerMocks").coverArtExtractorMock());
jest.mock("../../services/artwork", () => require("./helpers/scannerMocks").artworkMock());
jest.mock("../../services/artistCountsService", () => require("./helpers/scannerMocks").artistCountsServiceMock());
jest.mock("../../services/imageStorage", () => require("./helpers/scannerMocks").imageStorageMock());

import fs from "fs";
import os from "os";
import path from "path";
import { parseFile } from "music-metadata";
import { prisma } from "../../utils/db";
import { MusicScannerService } from "../musicScanner";

jest.setTimeout(60_000);

const P = "Scanlarge";
const ARTIST = `${P} Artist`;
const REL = path.join("album", "long.wav");
const SIZE = 3 * 1024 ** 3;

let musicDir: string;

async function wipe(): Promise<void> {
    await prisma.$executeRawUnsafe(`DELETE FROM "Track" WHERE "albumId" IN (SELECT a.id FROM "Album" a JOIN "Artist" ar ON ar.id = a."artistId" WHERE ar.name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Album" WHERE "artistId" IN (SELECT id FROM "Artist" WHERE name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Artist" WHERE name LIKE $1`, `${P}%`);
}

beforeEach(async () => {
    await wipe();
    musicDir = fs.mkdtempSync(path.join(os.tmpdir(), "scanlarge-"));
    const file = path.join(musicDir, REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    fs.truncateSync(file, SIZE);
    (parseFile as jest.Mock).mockReset();
    (parseFile as jest.Mock).mockResolvedValue({
        common: { title: "Long take", artist: ARTIST, albumartist: ARTIST, album: `${P} Album`, track: { no: 1 }, disk: { no: 1 }, year: 2024 },
        format: { duration: 7200, codec: "PCM", container: "WAVE", bitrate: 3_072_000 },
        native: {},
    });
});

afterEach(() => {
    fs.rmSync(musicDir, { recursive: true, force: true });
});

afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

it("files the song with its whole size, and leaves it alone while it is unchanged", async () => {
    const first = await new MusicScannerService().scanLibrary(musicDir);
    expect(first.errors).toEqual([]);
    expect((await prisma.track.findUniqueOrThrow({ where: { filePath: REL } })).fileSize).toBe(BigInt(SIZE));

    (parseFile as jest.Mock).mockClear();
    await new MusicScannerService().scanLibrary(musicDir);
    expect(parseFile).not.toHaveBeenCalled();
});
