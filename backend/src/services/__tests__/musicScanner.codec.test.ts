/**
 * The codec a scan stores for a song: what music-metadata names (`format.codec`, else `format.container`, for the
 * formats that have no codec), and none when it names neither, never a made-up "audio/mpeg". Real scanner, temp folder
 * and test database; stand-in tags.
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

const P = "Scancodec";
const ARTIST = `${P} Artist`;
const ALBUM = `${P} Album`;

let musicDir: string;
/** What each file's headers name, by absolute path. */
const named = new Map<string, { codec?: string; container?: string; lossless?: boolean; bitrate?: number }>();

async function wipe(): Promise<void> {
    await prisma.$executeRawUnsafe(`DELETE FROM "Track" WHERE "albumId" IN (SELECT a.id FROM "Album" a JOIN "Artist" ar ON ar.id = a."artistId" WHERE ar.name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Album" WHERE "artistId" IN (SELECT id FROM "Artist" WHERE name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Artist" WHERE name LIKE $1`, `${P}%`);
}

function put(name: string, format: { codec?: string; container?: string; lossless?: boolean; bitrate?: number }): void {
    const file = path.join(musicDir, "album", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `dummy audio ${name} ${Math.random()}`);
    named.set(file, format);
}

const mimeOf = async (rel: string) => (await prisma.track.findUniqueOrThrow({ where: { filePath: path.join("album", rel) } })).mime;

beforeEach(async () => {
    await wipe();
    musicDir = fs.mkdtempSync(path.join(os.tmpdir(), "scancodec-"));
    named.clear();
    (parseFile as jest.Mock).mockReset();
    (parseFile as jest.Mock).mockImplementation(async (file: string) => ({
        common: { title: path.basename(file), artist: ARTIST, albumartist: ARTIST, album: ALBUM, track: { no: 1 }, disk: { no: 1 }, year: 2024 },
        format: { duration: 180, ...named.get(file) },
        native: {},
    }));
});

afterEach(() => {
    fs.rmSync(musicDir, { recursive: true, force: true });
});

afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

describe("a scan's stored codec", () => {
    it("is the codec music-metadata names, and the container for a file with no codec", async () => {
        put("a.mp3", { codec: "MPEG 1 Layer 3", container: "MPEG" });
        put("b.ape", { container: "Monkey's Audio" });
        put("c.wav", { container: "WAVE" });
        put("e.wma", { codec: "", container: "ASF/audio" });

        await new MusicScannerService().scanLibrary(musicDir);

        expect(await mimeOf("a.mp3")).toBe("MPEG 1 Layer 3");
        expect(await mimeOf("b.ape")).toBe("Monkey's Audio");
        expect(await mimeOf("c.wav")).toBe("WAVE");
        expect(await mimeOf("e.wma")).toBe("ASF/audio");
    });

    it("names a WavPack file as WavPack, and says hybrid for a lossy one, and only for WavPack", async () => {
        put("g.wv", { codec: "PCM", container: "WavPack", lossless: false });
        put("h.wv", { codec: "PCM", container: "WavPack", lossless: true });
        put("i.wav", { codec: "IEEE_FLOAT", container: "WAVE", lossless: false });

        await new MusicScannerService().scanLibrary(musicDir);

        expect(await mimeOf("g.wv")).toBe("WavPack PCM (hybrid)");
        expect(await mimeOf("h.wv")).toBe("WavPack PCM");
        expect(await mimeOf("i.wav")).toBe("IEEE_FLOAT");
    });

    it("checks an unchanged WavPack stored as a bare PCM once, from its headers, and never re-reads it after", async () => {
        put("g.wv", { codec: "PCM", container: "WavPack", lossless: false, bitrate: 320_000 });
        put("h.wv", { codec: "PCM", container: "WavPack", lossless: true, bitrate: 900_000 });
        put("a.mp3", { codec: "MPEG 1 Layer 3", container: "MPEG", bitrate: 320_000 });
        await new MusicScannerService().scanLibrary(musicDir);
        await prisma.track.updateMany({ where: { filePath: { endsWith: ".wv" } }, data: { mime: "PCM" } });
        const before = await prisma.track.findMany({ where: { filePath: { endsWith: ".wv" } }, select: { id: true } });

        await new MusicScannerService().scanLibrary(musicDir);

        expect(await mimeOf("g.wv")).toBe("WavPack PCM (hybrid)");
        expect(await mimeOf("h.wv")).toBe("WavPack PCM");
        expect(await mimeOf("a.mp3")).toBe("MPEG 1 Layer 3");
        const after = await prisma.track.findMany({ where: { filePath: { endsWith: ".wv" } }, select: { id: true } });
        expect(after.map((t) => t.id).sort()).toEqual(before.map((t) => t.id).sort());

        (parseFile as jest.Mock).mockClear();
        await new MusicScannerService().scanLibrary(musicDir);
        expect(parseFile).not.toHaveBeenCalled();
    });

    it("is none when the file names neither, never a made-up audio/mpeg", async () => {
        put("f.ape", {});

        await new MusicScannerService().scanLibrary(musicDir);

        expect(await mimeOf("f.ape")).toBeNull();
    });
});
