/**
 * A downloaded file's place in the music folder is built from names other people chose (a playlist's artist and
 * album, a Soulseek peer's file name). Each name becomes one safe folder or file name, and the result never leaves the
 * music folder; names are otherwise kept as they are. Removing a short attempt's files compares real paths, so a link
 * inside the music folder never reaches a file outside it.
 */
import fs from "fs/promises";
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { logger } from "../logger";
import { pathInMusicFolder, placeInMusicFolder, removeFromMusicFolder, safePathPart } from "../musicFolderPath";

const MUSIC = path.resolve("/srv/music");

/** Whether the temp folder keeps "a" and "A" apart (Linux does; macOS's default disk does not). */
const tmpIsCaseSensitive = (() => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "kima-case-"));
    mkdirSync(path.join(dir, "a"));
    mkdirSync(path.join(dir, "A"), { recursive: true });
    const sensitive = readdirSync(dir).length === 2;
    rmSync(dir, { recursive: true, force: true });
    return sensitive;
})();

describe("safePathPart", () => {
    it.each([
        ["..", "_"],
        [".", "_"],
        ["...", "_"],
        ["", "_"],
        ["   ", "_"],
        ["a/b", "a_b"],
        ["a\\b", "a_b"],
        ['AC:DC <live> "x" |?*', "AC_DC _live_ _x_ ___"],
        ["tab\there", "tab_here"],
    ])("makes %p into %p", (name, safe) => {
        expect(safePathPart(name)).toBe(safe);
    });

    it.each(["...And You Will Know Us by the Trail of Dead", ".hack", "Sigur Rós", "Vol. 2", "  padded  "])(
        "keeps %p as a name",
        (name) => {
            expect(safePathPart(name)).toBe(name.trim());
        },
    );

    it("writes a decomposed name composed (NFC), so both forms name one file", () => {
        expect(safePathPart("Sigur Ro\u0301s")).toBe("Sigur R\u00f3s");
    });
});

describe("placeInMusicFolder", () => {
    let music: string;
    beforeEach(async () => {
        music = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "kima-place-")));
    });
    afterEach(() => fs.rm(music, { recursive: true, force: true }));

    it("joins the safe names under the music folder when nothing is there yet", async () => {
        expect(await placeInMusicFolder(music, "Low", "Things", "01.flac")).toBe(path.join(music, "Low", "Things", "01.flac"));
    });

    it("reuses folders and a file already there whose names differ only in case", async () => {
        await fs.mkdir(path.join(music, "Low", "Things"), { recursive: true });
        await fs.writeFile(path.join(music, "Low", "Things", "01 Sunflower.flac"), "x");

        expect(await placeInMusicFolder(music, "LOW", "things", "01 sunflower.FLAC"))
            .toBe(path.join(music, "Low", "Things", "01 Sunflower.flac"));
    });

    it("reuses a folder whose name is stored decomposed", async () => {
        const decomposed = "Sigur Ro\u0301s";
        await fs.mkdir(path.join(music, decomposed));
        const [stored] = await fs.readdir(music);

        expect(await placeInMusicFolder(music, "sigur r\u00f3s", "x.flac")).toBe(path.join(music, stored, "x.flac"));
    });

    it("follows a link to a folder", async () => {
        await fs.mkdir(path.join(music, "elsewhere"));
        await fs.symlink(path.join(music, "elsewhere"), path.join(music, "Low"));

        expect(await placeInMusicFolder(music, "LOW", "x.flac")).toBe(path.join(music, "Low", "x.flac"));
    });

    (tmpIsCaseSensitive ? it : it.skip)("of two variants, takes the folder already holding the next name", async () => {
        await fs.mkdir(path.join(music, "LOW"));
        await fs.mkdir(path.join(music, "Low", "Things"), { recursive: true });

        expect(await placeInMusicFolder(music, "LOW", "things", "x.flac")).toBe(path.join(music, "Low", "Things", "x.flac"));
        expect(await placeInMusicFolder(music, "low", "Other", "x.flac")).toBe(path.join(music, "LOW", "Other", "x.flac"));
    });

    it("takes only a folder for a folder's name", async () => {
        await fs.writeFile(path.join(music, "low"), "x");

        expect(await placeInMusicFolder(music, "Low", "x.flac")).toBe(path.join(music, "Low", "x.flac"));
    });

    it.each([[["..", "..", "x.flac"]], [["../..", "etc", "passwd"]]])("never leaves the music folder for %p", async (parts) => {
        expect((await placeInMusicFolder(music, ...parts)).startsWith(music + path.sep)).toBe(true);
    });
});

describe("pathInMusicFolder", () => {
    it("joins the safe names under the music folder", () => {
        expect(pathInMusicFolder(MUSIC, "Singles", "Low", "Things", "01.flac")).toBe(path.join(MUSIC, "Singles", "Low", "Things", "01.flac"));
    });

    it("works with the music folder at the root of the disk", () => {
        expect(pathInMusicFolder("/", "Low", "x.flac")).toBe(path.join("/", "Low", "x.flac"));
    });

    it.each([
        [["..", "..", "x.flac"]],
        [["Singles", "..", "..", ".."]],
        [["../..", "etc", "passwd"]],
    ])("never leaves the music folder for %p", (parts) => {
        const result = pathInMusicFolder(MUSIC, ...parts);
        expect(result.startsWith(MUSIC + path.sep)).toBe(true);
    });
});

describe("removeFromMusicFolder", () => {
    let tmp: string;
    let music: string;
    let outside: string;

    beforeEach(async () => {
        tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "kima-remove-")));
        music = path.join(tmp, "music");
        outside = path.join(tmp, "other-disk");
        await fs.mkdir(music);
        await fs.mkdir(outside);
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await fs.rm(tmp, { recursive: true, force: true });
    });

    const exists = (p: string) => fs.access(p).then(() => true, () => false);

    it("deletes a file inside and its empty folders up to, not including, the music folder", async () => {
        const file = path.join(music, "Singles", "Low", "01.flac");
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "x");

        await removeFromMusicFolder(music, [file]);

        expect(await exists(path.join(music, "Singles"))).toBe(false);
        expect(await exists(music)).toBe(true);
    });

    it("stops removing folders at one that still holds something", async () => {
        const file = path.join(music, "Singles", "Low", "01.flac");
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "x");
        await fs.writeFile(path.join(music, "Singles", "keep.flac"), "x");

        await removeFromMusicFolder(music, [file]);

        expect(await exists(path.join(music, "Singles", "Low"))).toBe(false);
        expect(await exists(path.join(music, "Singles", "keep.flac"))).toBe(true);
    });

    it("leaves a file reached through a link to a folder outside the music folder", async () => {
        await fs.writeFile(path.join(outside, "01.flac"), "x");
        await fs.symlink(outside, path.join(music, "Linked Artist"));

        const warn = jest.spyOn(logger, "warn");

        await removeFromMusicFolder(music, [path.join(music, "Linked Artist", "01.flac")]);

        expect(await exists(path.join(outside, "01.flac"))).toBe(true);
        expect(await exists(outside)).toBe(true);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("outside the music folder"));
    });

    it("leaves a file that is itself a link to a file outside", async () => {
        await fs.writeFile(path.join(outside, "01.flac"), "x");
        await fs.mkdir(path.join(music, "Low"));
        await fs.symlink(path.join(outside, "01.flac"), path.join(music, "Low", "01.flac"));

        await removeFromMusicFolder(music, [path.join(music, "Low", "01.flac")]);

        expect(await exists(path.join(outside, "01.flac"))).toBe(true);
    });

    it("works when the music folder is itself a link", async () => {
        const linkedMusic = path.join(tmp, "music-link");
        await fs.symlink(music, linkedMusic);
        const file = path.join(music, "Low", "01.flac");
        await fs.mkdir(path.dirname(file));
        await fs.writeFile(file, "x");

        await removeFromMusicFolder(linkedMusic, [path.join(linkedMusic, "Low", "01.flac")]);

        expect(await exists(path.join(music, "Low"))).toBe(false);
        expect(await exists(music)).toBe(true);
    });

    it("leaves a path outside the music folder", async () => {
        const file = path.join(outside, "01.flac");
        await fs.writeFile(file, "x");

        await removeFromMusicFolder(music, [file, path.join(music, "..", "other-disk", "01.flac")]);

        expect(await exists(file)).toBe(true);
    });

    it("skips a file that no longer exists and carries on with the rest", async () => {
        const file = path.join(music, "Low", "02.flac");
        await fs.mkdir(path.dirname(file));
        await fs.writeFile(file, "x");

        const warn = jest.spyOn(logger, "warn");

        await removeFromMusicFolder(music, [path.join(music, "Gone", "01.flac"), file]);

        expect(await exists(path.join(music, "Low"))).toBe(false);
        expect(warn).not.toHaveBeenCalled();
    });

    it("removes a link to a song elsewhere in the music folder, not the song", async () => {
        const song = path.join(music, "Albums", "01.flac");
        await fs.mkdir(path.dirname(song));
        await fs.writeFile(song, "x");
        await fs.mkdir(path.join(music, "Singles"));
        await fs.symlink(song, path.join(music, "Singles", "01.flac"));

        await removeFromMusicFolder(music, [path.join(music, "Singles", "01.flac")]);

        expect(await exists(song)).toBe(true);
        expect(await exists(path.join(music, "Singles"))).toBe(false);
    });

    it("answers the paths no longer there, removed now or already gone, and not the ones it left", async () => {
        const removed = path.join(music, "Low", "01.flac");
        await fs.mkdir(path.dirname(removed));
        await fs.writeFile(removed, "x");
        await fs.writeFile(path.join(outside, "01.flac"), "x");
        await fs.symlink(outside, path.join(music, "Linked"));
        const already = path.join(music, "Gone", "01.flac");
        const left = path.join(music, "Linked", "01.flac");

        expect(await removeFromMusicFolder(music, [removed, already, left])).toEqual({ gone: [removed, already], failed: [] });
    });

    it("answers every path as failed when the music folder cannot be read", async () => {
        const files = [path.join(tmp, "unmounted", "a", "01.flac"), path.join(tmp, "unmounted", "a", "02.flac")];

        expect(await removeFromMusicFolder(path.join(tmp, "unmounted"), files)).toEqual({ gone: [], failed: files });
    });

    it("answers every path as failed when the music folder is empty, as an unmounted drive's folder is", async () => {
        const files = [path.join(music, "Low", "01.flac")];

        expect(await removeFromMusicFolder(music, files)).toEqual({ gone: [], failed: files });
    });

    it("answers a file it could not remove as failed, and the rest as gone", async () => {
        const stuck = path.join(music, "Locked", "01.flac");
        const removed = path.join(music, "Low", "01.flac");
        await fs.mkdir(path.dirname(stuck));
        await fs.writeFile(stuck, "x");
        await fs.mkdir(path.dirname(removed));
        await fs.writeFile(removed, "x");
        const rm = fs.rm.bind(fs);
        jest.spyOn(fs, "rm").mockImplementation((target, options) =>
            String(target) === stuck ? Promise.reject(new Error("EROFS: read-only file system")) : rm(target, options),
        );

        expect(await removeFromMusicFolder(music, [stuck, removed])).toEqual({ gone: [removed], failed: [stuck] });
        expect(await exists(stuck)).toBe(true);
    });
});
