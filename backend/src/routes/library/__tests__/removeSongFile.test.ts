/**
 * removeSongFile(s) takes deleted songs' files off the music folder; a path that leaves the folder, or a file that will
 * not go, is logged and never throws. removeEmptiedFolders then removes each folder left holding only leftovers, up to
 * the music root. Real files in a temporary music folder.
 */

import fs from "fs";
import os from "os";
import path from "path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kima-removeSongFile-"));

jest.mock("../../../config", () => ({
  config: { music: { musicPath: root } },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import { logger } from "../../../utils/logger";
import { removeEmptiedFolders, removeSongFile, removeSongFiles } from "../trackPath";

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => jest.clearAllMocks());

describe("removeSongFile", () => {
  it("removes the file and answers its path", () => {
    fs.mkdirSync(path.join(root, "Artist"), { recursive: true });
    const file = path.join(root, "Artist", "01.flac");
    fs.writeFileSync(file, "x");

    expect(removeSongFile("Artist/01.flac")).toEqual({ status: "removed", path: file });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("answers the path with nothing removed when the file is already gone", () => {
    expect(removeSongFile("Artist/gone.flac")).toEqual({ status: "gone", path: path.join(root, "Artist", "gone.flac") });
  });

  it("counts a file that vanishes between the check and the removal as already gone, with nothing logged", () => {
    fs.mkdirSync(path.join(root, "Artist"), { recursive: true });
    const file = path.join(root, "Artist", "race.flac");
    fs.writeFileSync(file, "x");
    const unlink = jest.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      fs.rmSync(file);
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    });
    try {
      expect(removeSongFile("Artist/race.flac")).toEqual({ status: "gone", path: file });
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      unlink.mockRestore();
    }
  });

  it("refuses a path outside the music folder, and logs it", () => {
    const outside = path.join(os.tmpdir(), `kima-outside-${process.pid}`);
    fs.writeFileSync(outside, "x");
    try {
      expect(removeSongFile(`../${path.basename(outside)}`)).toEqual({ status: "outside" });
      expect(fs.existsSync(outside)).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Refused out-of-root track path"));
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it("answers failed, with the path, and logs when the file will not go", () => {
    fs.mkdirSync(path.join(root, "Dir"), { recursive: true });

    expect(removeSongFile("Dir")).toEqual({ status: "failed", path: path.join(root, "Dir") });
    expect(logger.warn).toHaveBeenCalledWith("[DELETE] Could not delete file:", expect.anything());
  });
});

describe("removeSongFiles", () => {
  it("counts removed and failed files, skips no-file and outside paths, lists the paths to tidy", () => {
    fs.mkdirSync(path.join(root, "Many", "Dir"), { recursive: true });
    const kept = path.join(root, "Many", "01.flac");
    fs.writeFileSync(kept, "x");

    const result = removeSongFiles([
      "Many/01.flac",
      "Many/gone.flac",
      "Many/Dir",
      null,
      "../escape.flac",
    ]);

    expect(result).toEqual({
      deletedFiles: 1,
      filesNotRemoved: 1,
      removedPaths: [kept, path.join(root, "Many", "gone.flac")],
    });
  });
});

describe("removeEmptiedFolders", () => {
  const music = path.join(root, "tidy");
  // The function stops at the music root, so these run in a fresh folder under it.
  const put = (rel: string) => {
    const full = path.join(music, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "x");
    return full;
  };
  const exists = (rel: string) => fs.existsSync(path.join(music, rel));
  /** Removes the songs at `rels`, then tidies after them, as a delete does. */
  const deleteSongs = (rels: string[]) => {
    const { removedPaths } = removeSongFiles(rels.map((rel) => `tidy/${rel}`));
    removeEmptiedFolders(removedPaths);
  };

  beforeEach(() => {
    fs.rmSync(music, { recursive: true, force: true });
    fs.mkdirSync(music, { recursive: true });
    put("keep/keep.flac");
  });

  it("removes a folder left holding cover art and a .nfo, and the parents it empties", () => {
    put("Band/Album/01.flac");
    put("Band/Album/cover.jpg");
    put("Band/Album/album.nfo");

    deleteSongs(["Band/Album/01.flac"]);

    expect(exists("Band")).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it("removes a parent holding only system files and a leftover-only sibling folder", () => {
    put("Band/Album/01.flac");
    put("Band/folder.jpg");
    put("Band/.DS_Store");
    put("Band/Other Album/cover.png");

    deleteSongs(["Band/Album/01.flac"]);

    expect(exists("Band")).toBe(false);
  });

  it("keeps a song that lands in the folder while it is being tidied", () => {
    put("Band/Album/01.flac");
    put("Band/Album/cover.jpg");
    const late = path.join(music, "Band/Album/02.flac");
    const realRmdir = fs.rmdirSync;
    const rmdir = jest.spyOn(fs, "rmdirSync").mockImplementationOnce((dir, opts) => {
      fs.writeFileSync(late, "x");
      return realRmdir(dir, opts);
    });
    try {
      deleteSongs(["Band/Album/01.flac"]);
    } finally {
      rmdir.mockRestore();
    }

    expect(fs.existsSync(late)).toBe(true);
  });

  it("removes a nested disc folder and the album folder above it", () => {
    put("Band/Album/CD1/01.flac");
    put("Band/Album/CD2/01.flac");
    put("Band/Album/folder.jpg");

    deleteSongs(["Band/Album/CD1/01.flac", "Band/Album/CD2/01.flac"]);

    expect(exists("Band")).toBe(false);
  });

  it("removes an album filed under a folder named for nothing in its tags", () => {
    put("Incoming/2024 rip [FLAC]/01.flac");
    put("Incoming/2024 rip [FLAC]/scans/back.png");

    deleteSongs(["Incoming/2024 rip [FLAC]/01.flac"]);

    expect(exists("Incoming")).toBe(false);
  });

  it("keeps a folder that still holds audio, scanned or not", () => {
    put("Mix/01.flac");
    put("Mix/02.mp3");
    put("Mix/cover.jpg");

    deleteSongs(["Mix/01.flac"]);

    expect(exists("Mix/02.mp3")).toBe(true);
    expect(exists("Mix/cover.jpg")).toBe(true);
  });

  it("keeps a folder holding any file it does not know as a leftover", () => {
    put("Mix/01.flac");
    put("Mix/mix.m3u");

    deleteSongs(["Mix/01.flac"]);

    expect(exists("Mix/mix.m3u")).toBe(true);
  });

  it("keeps the other artists of a genre folder", () => {
    put("Rock/Band A/Album/01.flac");
    put("Rock/Band B/Album/01.flac");

    deleteSongs(["Rock/Band A/Album/01.flac"]);

    expect(exists("Rock/Band A")).toBe(false);
    expect(exists("Rock/Band B/Album/01.flac")).toBe(true);
  });

  it("keeps a parent holding another program's empty folder", () => {
    put("Rock/Band A/Album/01.flac");
    fs.mkdirSync(path.join(music, "Rock/Band Z"), { recursive: true });

    deleteSongs(["Rock/Band A/Album/01.flac"]);

    expect(exists("Rock/Band A")).toBe(false);
    expect(exists("Rock/Band Z")).toBe(true);
  });

  it("keeps a folder holding a link, and what the link points at", () => {
    put("Band/Album/01.flac");
    put("Elsewhere/song.flac");
    fs.symlinkSync(path.join(music, "Elsewhere"), path.join(music, "Band/Album/linked"));

    deleteSongs(["Band/Album/01.flac"]);

    expect(exists("Band/Album")).toBe(true);
    expect(exists("Elsewhere/song.flac")).toBe(true);
  });

  it("never removes a folder reached through a link leading out of the music folder", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "kima-tidy-outside-"));
    try {
      fs.mkdirSync(path.join(outside, "Album"));
      fs.writeFileSync(path.join(outside, "Album", "cover.jpg"), "x");
      fs.writeFileSync(path.join(outside, "Album", "01.flac"), "x");
      fs.symlinkSync(outside, path.join(music, "Linked"));

      removeEmptiedFolders([path.join(music, "Linked", "Album", "01.flac")]);

      expect(fs.existsSync(path.join(outside, "Album", "cover.jpg"))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("removes every emptied parent, stopping at the music folder", () => {
    fs.rmSync(path.join(music, "keep"), { recursive: true });
    put("01.flac");

    deleteSongs(["01.flac"]);

    expect(fs.existsSync(music)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });
});
