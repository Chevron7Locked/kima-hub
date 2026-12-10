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
import { PLAYABLE_SONG } from "../../utils/playableSong";
import { MusicScannerService } from "../musicScanner";

jest.setTimeout(60_000);

const P = "Scancodec";
const ARTIST = `${P} Artist`;
const ALBUM = `${P} Album`;

let musicDir: string;
/** What each file's headers name, by absolute path. */
const named = new Map<string, { codec?: string; container?: string; lossless?: boolean; bitrate?: number; hasAudio?: boolean }>();

async function wipe(): Promise<void> {
    await prisma.$executeRawUnsafe(`DELETE FROM "Track" WHERE "albumId" IN (SELECT a.id FROM "Album" a JOIN "Artist" ar ON ar.id = a."artistId" WHERE ar.name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Album" WHERE "artistId" IN (SELECT id FROM "Artist" WHERE name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Artist" WHERE name LIKE $1`, `${P}%`);
}

function put(
    name: string,
    format: { codec?: string; container?: string; lossless?: boolean; bitrate?: number; hasAudio?: boolean },
    content = `dummy audio ${name} ${Math.random()}`,
): void {
    const file = path.join(musicDir, "album", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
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

    it("reads an unchanged song whose headers give no bitrate once, not on every scan", async () => {
        put("a.mp3", { codec: "MPEG 1 Layer 3", container: "MPEG" });
        await new MusicScannerService().scanLibrary(musicDir);

        (parseFile as jest.Mock).mockClear();
        await new MusicScannerService().scanLibrary(musicDir);
        expect(parseFile).toHaveBeenCalledTimes(1);

        (parseFile as jest.Mock).mockClear();
        await new MusicScannerService().scanLibrary(musicDir);
        expect(parseFile).not.toHaveBeenCalled();
    });
});

describe("a file whose headers found no audio", () => {
    it("is not filed as a song, and a song that becomes one is marked corrupt", async () => {
        put("a.wav", { container: "WAVE" });
        put("b.wav", { hasAudio: false });
        const first = await new MusicScannerService().scanLibrary(musicDir);

        expect(first.errors.map((e) => path.basename(e.file))).toEqual(["b.wav"]);
        expect(await prisma.track.findUnique({ where: { filePath: path.join("album", "b.wav") } })).toBeNull();

        const file = path.join(musicDir, "album", "a.wav");
        fs.writeFileSync(file, "no longer a wave file");
        fs.utimesSync(file, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
        named.set(file, { hasAudio: false });
        await new MusicScannerService().scanLibrary(musicDir);

        const song = await prisma.track.findUniqueOrThrow({ where: { filePath: path.join("album", "a.wav") } });
        expect(song.corrupt).toBe(true);
    });

    it("marks an unchanged song corrupt when its headers, read to fill a bitrate, find no audio", async () => {
        put("a.wav", { container: "WAVE" });
        await new MusicScannerService().scanLibrary(musicDir);
        named.set(path.join(musicDir, "album", "a.wav"), { hasAudio: false });

        const second = await new MusicScannerService().scanLibrary(musicDir);

        const song = await prisma.track.findUniqueOrThrow({ where: { filePath: path.join("album", "a.wav") } });
        expect(song.corrupt).toBe(true);
        expect(second.errors.map((e) => path.basename(e.file))).toEqual(["a.wav"]);
    });

    it("leaves a song marked corrupt for no audio alone while its file keeps finding none", async () => {
        put("a.wav", { container: "WAVE" });
        await new MusicScannerService().scanLibrary(musicDir);
        named.set(path.join(musicDir, "album", "a.wav"), { hasAudio: false });
        await new MusicScannerService().scanLibrary(musicDir);

        const third = await new MusicScannerService().scanLibrary(musicDir);

        expect(third.tracksCorrupt).toBe(0);
        expect((await prisma.track.findUniqueOrThrow({ where: { filePath: path.join("album", "a.wav") } })).corrupt).toBe(true);
    });

    it("files a song whose headers report no audio but name a codec (an ASF without its codec list)", async () => {
        put("a.wma", { codec: "Windows Media Audio 9", container: "ASF", hasAudio: false });

        const first = await new MusicScannerService().scanLibrary(musicDir);

        expect(first.errors).toEqual([]);
        expect(await mimeOf("a.wma")).toBe("Windows Media Audio 9");
    });

    it.each(["RF64", "RIFX", "BW64"])("files a %s WAV the parser could not read", async (id) => {
        put("a.wav", { hasAudio: false }, `${id} dummy wave ${Math.random()}`);

        const first = await new MusicScannerService().scanLibrary(musicDir);

        expect(first.errors).toEqual([]);
        const filed = await prisma.track.findFirst({ where: { filePath: path.join("album", "a.wav"), ...PLAYABLE_SONG } });
        expect(filed).not.toBeNull();
    });

    it("refuses a .wav whose content is an MP3 but not an RF64 one, and leaves the RF64 row alone on the next scan", async () => {
        put("a.wav", { hasAudio: false }, "ID3 an mp3 named wav");
        put("b.wav", { hasAudio: false }, "RF64 a real one");

        const first = await new MusicScannerService().scanLibrary(musicDir);
        await new MusicScannerService().scanLibrary(musicDir);

        expect(first.errors.map((e) => path.basename(e.file))).toEqual(["a.wav"]);
        const b = await prisma.track.findUniqueOrThrow({ where: { filePath: path.join("album", "b.wav") } });
        expect(b.corrupt).toBe(false);
    });
});

describe("a file that is empty or changed in size", () => {
    it("marks an existing song corrupt once its file is empty, and files it again when the same file returns", async () => {
        put("a.mp3", { codec: "MPEG 1 Layer 3", container: "MPEG", bitrate: 320_000 });
        await new MusicScannerService().scanLibrary(musicDir);
        const file = path.join(musicDir, "album", "a.mp3");
        const original = fs.statSync(file);
        const content = fs.readFileSync(file);

        fs.writeFileSync(file, "");
        const second = await new MusicScannerService().scanLibrary(musicDir);

        expect(second.tracksCorrupt).toBe(1);
        expect(second.errors.map((e) => path.basename(e.file))).toEqual(["a.mp3"]);
        expect((await prisma.track.findFirst({ where: { filePath: path.join("album", "a.mp3"), ...PLAYABLE_SONG } }))).toBeNull();

        const third = await new MusicScannerService().scanLibrary(musicDir);
        expect(third.tracksCorrupt).toBe(0);
        expect(third.errors).toEqual([]);

        fs.writeFileSync(file, content);
        fs.utimesSync(file, original.atime, original.mtime);
        await new MusicScannerService().scanLibrary(musicDir);
        expect((await prisma.track.findFirst({ where: { filePath: path.join("album", "a.mp3"), ...PLAYABLE_SONG } }))).not.toBeNull();
    });

    it("reads a song again when its size differs though its modified time does not", async () => {
        put("a.mp3", { codec: "MPEG 1 Layer 3", container: "MPEG", bitrate: 320_000 });
        await new MusicScannerService().scanLibrary(musicDir);
        const file = path.join(musicDir, "album", "a.mp3");
        const original = fs.statSync(file);

        fs.writeFileSync(file, "a different file of another length");
        fs.utimesSync(file, original.atime, original.mtime);
        (parseFile as jest.Mock).mockClear();
        await new MusicScannerService().scanLibrary(musicDir);

        expect(parseFile).toHaveBeenCalled();
        const row = await prisma.track.findUniqueOrThrow({ where: { filePath: path.join("album", "a.mp3") } });
        expect(row.fileSize).toBe(BigInt(fs.statSync(file).size));
    });

    it("does not read a song whose stored size is unknown (0) when its time is unchanged", async () => {
        put("a.mp3", { codec: "MPEG 1 Layer 3", container: "MPEG", bitrate: 320_000 });
        await new MusicScannerService().scanLibrary(musicDir);
        await prisma.track.updateMany({ where: { filePath: path.join("album", "a.mp3") }, data: { fileSize: 0 } });

        (parseFile as jest.Mock).mockClear();
        await new MusicScannerService().scanLibrary(musicDir);

        expect(parseFile).not.toHaveBeenCalled();
    });
});
