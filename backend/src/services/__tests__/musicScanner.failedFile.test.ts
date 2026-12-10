/**
 * A scan keeps what it knew of a file from before it read the file's tags, so a file replaced mid-scan is read again;
 * and a song already flagged corrupt that fails again on the same file with the same error is left as it is. Real
 * scanner, temp folder and test database; stand-in tags.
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

const P = "Scanfailed";
const ARTIST = `${P} Artist`;
const ALBUM = `${P} Album`;
const REL = path.join("album", "a.mp3");

let musicDir: string;
let file: string;

async function wipe(): Promise<void> {
    await prisma.$executeRawUnsafe(`DELETE FROM "Track" WHERE "albumId" IN (SELECT a.id FROM "Album" a JOIN "Artist" ar ON ar.id = a."artistId" WHERE ar.name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Album" WHERE "artistId" IN (SELECT id FROM "Artist" WHERE name LIKE $1)`, `${P}%`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Artist" WHERE name LIKE $1`, `${P}%`);
}

const tags = (name: string) => ({
    common: { title: name, artist: ARTIST, albumartist: ARTIST, album: ALBUM, track: { no: 1 }, disk: { no: 1 }, year: 2024 },
    format: { duration: 180, codec: "MPEG 1 Layer 3", container: "MPEG", bitrate: 320_000 },
    native: {},
});
const song = () => prisma.track.findUniqueOrThrow({ where: { filePath: REL } });
const later = () => new Date(Date.now() + 60_000);

beforeEach(async () => {
    await wipe();
    musicDir = fs.mkdtempSync(path.join(os.tmpdir(), "scanfailed-"));
    file = path.join(musicDir, REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "the first version");
    (parseFile as jest.Mock).mockReset();
    (parseFile as jest.Mock).mockImplementation(async (f: string) => tags(path.basename(f)));
});

afterEach(() => {
    fs.rmSync(musicDir, { recursive: true, force: true });
});

afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

describe("a file replaced while a scan reads its tags", () => {
    it("is stored as it was before the read, so the next scan reads it again", async () => {
        const before = fs.statSync(file);
        let replaced = false;
        (parseFile as jest.Mock).mockImplementation(async (f: string) => {
            if (!replaced) {
                replaced = true;
                fs.writeFileSync(f, "the second version, which is longer");
                fs.utimesSync(f, later(), later());
            }
            return tags(path.basename(f));
        });

        await new MusicScannerService().scanLibrary(musicDir);
        expect((await song()).fileSize).toBe(BigInt(before.size));

        (parseFile as jest.Mock).mockClear();
        await new MusicScannerService().scanLibrary(musicDir);

        expect(parseFile).toHaveBeenCalled();
        expect((await song()).fileSize).toBe(BigInt(fs.statSync(file).size));
    });
});

describe("a song already flagged corrupt that fails again", () => {
    async function flaggedCorrupt(message = "unreadable"): Promise<void> {
        await new MusicScannerService().scanLibrary(musicDir);
        (parseFile as jest.Mock).mockRejectedValue(new Error(message));
        fs.utimesSync(file, later(), later());
        const first = await new MusicScannerService().scanLibrary(musicDir);
        expect(first.tracksCorrupt).toBe(1);
        expect(first.errors).toHaveLength(1);
    }

    it("is left alone when the file and the error are the same: nothing written, counted or listed", async () => {
        await flaggedCorrupt();
        const track = await song();
        await prisma.trackStage.create({ data: { trackId: track.id, stage: "analysis", failures: 2, lastErrorMessage: "kept" } });

        (parseFile as jest.Mock).mockClear();
        const again = await new MusicScannerService().scanLibrary(musicDir);

        expect(parseFile).toHaveBeenCalled();
        expect(again.tracksCorrupt).toBe(0);
        expect(again.errors).toEqual([]);
        expect((await song()).updatedAt).toEqual(track.updatedAt);
        expect(await prisma.trackStage.findFirstOrThrow({ where: { trackId: track.id } })).toMatchObject({ failures: 2, lastErrorMessage: "kept" });
    });

    it("is read and filed when a good file returns with its old modified time and size", async () => {
        const original = fs.statSync(file);
        const content = fs.readFileSync(file);
        await flaggedCorrupt();
        expect((await song()).fileModified.getTime()).toBe(original.mtime.getTime());

        fs.writeFileSync(file, content);
        fs.utimesSync(file, original.atime, original.mtime);
        (parseFile as jest.Mock).mockImplementation(async (f: string) => tags(path.basename(f)));
        await new MusicScannerService().scanLibrary(musicDir);

        expect(await prisma.track.findFirst({ where: { filePath: REL, ...PLAYABLE_SONG } })).not.toBeNull();
    });

    it("is read again on every scan, and not marked again, while the same file still fails", async () => {
        await flaggedCorrupt();
        (parseFile as jest.Mock).mockClear();

        const again = await new MusicScannerService().scanLibrary(musicDir);

        expect(parseFile).toHaveBeenCalled();
        expect(again.tracksCorrupt).toBe(0);
    });

    it("is marked again when the error differs", async () => {
        await flaggedCorrupt("unreadable");
        (parseFile as jest.Mock).mockRejectedValue(new Error("a different failure"));

        const again = await new MusicScannerService().scanLibrary(musicDir);

        expect(again.tracksCorrupt).toBe(1);
        expect(again.errors.map((e) => e.error)).toEqual(["a different failure"]);
    });

    it("is marked again when the file changed, and plays again once it reads", async () => {
        await flaggedCorrupt();
        fs.writeFileSync(file, "a changed file");
        const changed = await new MusicScannerService().scanLibrary(musicDir);
        expect(changed.tracksCorrupt).toBe(1);

        (parseFile as jest.Mock).mockImplementation(async (f: string) => tags(path.basename(f)));
        fs.utimesSync(file, later(), later());
        await new MusicScannerService().scanLibrary(musicDir);

        expect(await prisma.track.findFirst({ where: { filePath: REL, ...PLAYABLE_SONG } })).not.toBeNull();
    });

    it("is read again, and files again with its questions reopened, when the same file reads this time", async () => {
        await flaggedCorrupt();
        const track = await song();
        await prisma.trackStage.create({ data: { trackId: track.id, stage: "analysis", status: "failed", failures: 2 } });

        (parseFile as jest.Mock).mockImplementation(async (f: string) => tags(path.basename(f)));
        const again = await new MusicScannerService().scanLibrary(musicDir);

        expect(again.tracksUpdated).toBe(1);
        expect(await prisma.track.findFirst({ where: { filePath: REL, ...PLAYABLE_SONG } })).not.toBeNull();
        expect(await prisma.trackStage.findFirstOrThrow({ where: { trackId: track.id } })).toMatchObject({ status: "pending", failures: 0 });
    });
});
