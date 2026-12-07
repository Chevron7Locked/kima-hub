// Song files off disk for the library's track, album and artist deletes: resolving a stored path inside the music root,
// removing the file (album and artist deletes also tidy the folders it leaves). `resolveWithinMusicRoot` also serves
// reads. Not through here: a Discover clear (its own removal, using the resolver and link check) and the files a
// download attempt leaves (`songFiles.ts`).
import fs from "fs";
import path from "path";
import { config } from "../../config";
import { logger } from "../../utils/logger";

/** Joins path segments under the music directory, or null if the result escapes it or is the root. Use it for every
 * path built from database values, above all before deleting: names come from file tags, and a tag like "../../tmp/x"
 * would otherwise reach `fs.rmSync`. */
export function resolveWithinMusicRoot(...segments: string[]): string | null {
  // Backslashes are normalised because a Windows-scanned library stores them,
  // and `path.resolve` on posix would treat "..\\.." as one odd filename
  // rather than as traversal.
  const normalized = segments.map((s) => s.replace(/\\/g, "/"));
  const resolvedMusicPath = path.resolve(config.music.musicPath);
  const absolutePath = path.resolve(resolvedMusicPath, ...normalized);

  if (!absolutePath.startsWith(resolvedMusicPath + path.sep)) {
    return null;
  }

  return absolutePath;
}

/** What a listener is told when a delete would have to reach past the music folder. */
export const LINKED_OUT_REFUSAL =
  "This music is in a linked folder outside your music folder, so Kima can't delete it. Remove the link instead.";

/** Whether a stored song's folder is behind a link leading out of the music folder. Deleting would reach a file outside
 * the library, and dropping only the row would bring the song back on the next scan, so the delete is refused whole.
 * A song that is itself a link is fine: only the link goes. A missing folder has nothing to delete; an unreadable one
 * counts as leading out. */
export function isBehindLinkOut(filePath: string): boolean {
  const absolutePath = resolveWithinMusicRoot(filePath);
  if (!absolutePath) return false;
  try {
    const realRoot = fs.realpathSync(path.resolve(config.music.musicPath));
    const realFolder = fs.realpathSync(path.dirname(absolutePath));
    return realFolder !== realRoot && !realFolder.startsWith(realRoot + path.sep);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** What became of a deleted song's file: taken off disk, already gone, outside the music folder (left alone), or not
 * removable (an unreadable or busy file; the path is kept for the notice). */
export type SongFileRemoval =
  | { status: "removed"; path: string }
  | { status: "gone"; path: string }
  | { status: "outside" }
  | { status: "failed"; path: string };

/**
 * Removes a deleted song's file, after its row is gone. A refusal or failure is logged and never throws: the caller
 * tells the person from the status, and the delete itself stands.
 */
export function removeSongFile(filePath: string): SongFileRemoval {
  const absolutePath = resolveWithinMusicRoot(filePath);
  if (!absolutePath) {
    logger.warn(`[DELETE] Refused out-of-root track path: ${filePath}`);
    return { status: "outside" };
  }
  try {
    fs.unlinkSync(absolutePath);
    return { status: "removed", path: absolutePath };
  } catch (err) {
    // A file already gone, however it went, is what the delete wanted.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "gone", path: absolutePath };
    logger.warn("[DELETE] Could not delete file:", err);
    return { status: "failed", path: absolutePath };
  }
}

/** Removes the files of deleted songs (a song with no stored file is skipped). Answers how many went, how many would
 * not, and the paths of those taken off or already gone, which are the folders to tidy. */
export function removeSongFiles(filePaths: Iterable<string | null>): {
  deletedFiles: number;
  filesNotRemoved: number;
  removedPaths: string[];
} {
  let deletedFiles = 0;
  let filesNotRemoved = 0;
  const removedPaths: string[] = [];
  for (const filePath of filePaths) {
    if (!filePath) continue;
    const removal = removeSongFile(filePath);
    if (removal.status === "outside") continue;
    if (removal.status === "failed") filesNotRemoved++;
    else removedPaths.push(removal.path);
    if (removal.status === "removed") deletedFiles++;
  }
  return { deletedFiles, filesNotRemoved, removedPaths };
}

/**
 * Files a deleted album leaves behind that nobody needs once its songs are gone: art, tags, rips' side files, system
 * files.
 */
const LEFTOVER_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".nfo", ".cue", ".lrc", ".log"]);
const LEFTOVER_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/**
 * Whether everything under `dir` is leftovers. Any other file, any link, an empty folder inside it (one another program
 * made, such as Lidarr for an artist it watches) or anything unreadable says no.
 */
function onlyLeftovers(dir: string, inner = false): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (inner && entries.length === 0) return false;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        if (!onlyLeftovers(path.join(dir, entry.name), true)) return false;
      } else if (!isLeftover(entry.name)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isLeftover(name: string): boolean {
  return LEFTOVER_NAMES.has(name.toLowerCase()) || LEFTOVER_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/** Removes the leftovers under `dir`, then each folder, deepest first. Folders go one at a time, never recursively,
 * so a file that lands after the check keeps its folder: the removal throws instead. */
function removeLeftovers(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) removeLeftovers(child);
    else if (!entry.isSymbolicLink() && isLeftover(entry.name)) fs.unlinkSync(child);
  }
  fs.rmdirSync(dir);
}

/** After song files are deleted (pass `removedPaths` from `removeSongFiles`): each folder that held them goes, with
 * what is left in it, when that is only leftovers, and so does each parent the same holds for, up to the music root.
 * A folder is never removed for its name, so music filed by genre or in shared folders keeps everyone else's files. */
export function removeEmptiedFolders(songPaths: string[]): void {
  const root = path.resolve(config.music.musicPath);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return;
  }
  const folders = [...new Set(songPaths.map((p) => path.dirname(p)))].sort((a, b) => b.length - a.length);
  for (const folder of folders) {
    for (let dir = folder; dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
      if (!fs.existsSync(dir)) continue;
      try {
        const real = fs.realpathSync(dir);
        if (!real.startsWith(realRoot + path.sep) || !onlyLeftovers(real)) break;
        removeLeftovers(real);
      } catch (err: any) {
        logger.warn(`[DELETE] Could not tidy folder ${dir}: ${err?.message ?? err}`);
        break;
      }
    }
  }
}
