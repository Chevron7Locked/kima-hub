/**
 * Removing downloaded files from the music folder through `removeSongFiles`: a song whose file it removed reads missing
 * at once, as a scan would flag it, and a later scan that finds a file at that path again clears the flag. Temp
 * folders and the suite database.
 */
import fs from "fs/promises";
import os from "os";
import path from "path";
import { config } from "../../../config";
import { prisma } from "../../../utils/db";
import { PLAYABLE_SONG } from "../../../utils/playableSong";
import { markerMoves } from "../../../__tests__/helpers/libraryMarker";
import { removeSongFiles } from "../songFiles";

const P = "zz-songfiles_";
const id = (n: string) => `${P}${n}`;

let tmp: string;
let music: string;

async function clear(): Promise<void> {
    await prisma.artist.deleteMany({ where: { id: { startsWith: P } } });
}

/** A library song stored at `rel` (relative to the music folder, as the scan stores it), with its file written. */
async function song(n: string, rel: string, opts: { file?: boolean; missing?: boolean } = {}): Promise<string> {
    const { file = true, missing = false } = opts;
    if (!(await prisma.artist.findUnique({ where: { id: id("artist") } }))) {
        await prisma.artist.create({ data: { id: id("artist"), name: id("artist"), identityKey: id("artist-key") } });
        await prisma.album.create({
            data: {
                id: id("album"), rgMbid: id("rg"), artistId: id("artist"), identityKey: id("album-key"), title: id("album"),
                primaryType: "Album", location: "LIBRARY",
            },
        });
    }
    await prisma.track.create({
        data: {
            id: id(n), albumId: id("album"), title: n, trackNo: 1, duration: 100, filePath: rel, fileModified: new Date(),
            fileSize: 1, ...(missing ? { missingSince: new Date(Date.UTC(2020, 0, 1)) } : {}),
        },
    });
    if (file) {
        await fs.mkdir(path.dirname(path.join(music, rel)), { recursive: true });
        await fs.writeFile(path.join(music, rel), "x");
    }
    return id(n);
}

const row = (songId: string) => prisma.track.findUniqueOrThrow({ where: { id: songId } });
const playable = async (songId: string) =>
    (await prisma.track.findFirst({ where: { AND: [PLAYABLE_SONG, { id: songId }] }, select: { id: true } })) !== null;

beforeEach(async () => {
    await clear();
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "kima-songfiles-")));
    music = path.join(tmp, "music");
    await fs.mkdir(music);
    jest.spyOn(config, "music", "get").mockReturnValue({ ...config.music, musicPath: music });
});

afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
    await clear();
});

afterAll(() => prisma.$disconnect());

describe("removeSongFiles", () => {
    it("flags a song whose file it removed as missing, so it is no longer a playable song", async () => {
        const gone = await song("gone", path.join("Singles", "Low", "01.flac"));

        const before = Date.now();
        await removeSongFiles([path.join(music, "Singles", "Low", "01.flac")]);

        const after = await row(gone);
        expect(after.missingSince).not.toBeNull();
        expect(after.missingSince!.getTime()).toBeGreaterThanOrEqual(before - 1000);
        expect(await playable(gone)).toBe(false);
    });

    it("leaves songs at paths it did not remove, and keeps an already flagged song's first time", async () => {
        const stays = await song("stays", path.join("Singles", "Low", "02.flac"));
        const earlier = await song("earlier", path.join("Singles", "Low", "03.flac"), { file: false, missing: true });
        await song("gone", path.join("Singles", "Low", "01.flac"));

        await removeSongFiles([path.join(music, "Singles", "Low", "01.flac"), path.join(music, "Singles", "Low", "03.flac")]);

        expect((await row(stays)).missingSince).toBeNull();
        expect(await playable(stays)).toBe(true);
        expect((await row(earlier)).missingSince).toEqual(new Date(Date.UTC(2020, 0, 1)));
    });

    it("leaves a song whose file it left, reached through a link to a folder outside the music folder", async () => {
        const outside = path.join(tmp, "other-disk");
        await fs.mkdir(outside);
        await fs.writeFile(path.join(outside, "01.flac"), "x");
        await fs.symlink(outside, path.join(music, "Linked"));
        const linked = await song("linked", path.join("Linked", "01.flac"), { file: false });

        expect(await removeSongFiles([path.join(music, "Linked", "01.flac")])).toEqual({ gone: [], failed: [] });

        expect((await row(linked)).missingSince).toBeNull();
    });

    it("moves the library-changed marker when a playable song is flagged, and not when none is", async () => {
        await song("gone", path.join("Singles", "Low", "01.flac"));
        await fs.writeFile(path.join(music, "Singles", "loose.flac"), "x");

        expect(await markerMoves(() => removeSongFiles([path.join(music, "Singles", "Low", "01.flac")]))).toBe(true);
        expect(await markerMoves(() => removeSongFiles([path.join(music, "Singles", "loose.flac")]))).toBe(false);
    });
});
