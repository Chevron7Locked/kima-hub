import fs from "fs/promises";
import path from "path";
import { logger } from "./logger";

/** One folder or file name from a name someone else chose (a playlist's artist or album, a Soulseek peer's file name):
 * composed (NFC); path separators, characters filesystems refuse and control characters become "_", and a name that is
 * empty or only dots ("." and ".." walk the tree) becomes "_". Anything else, leading dots included, is kept. */
export function safePathPart(name: string): string {
    const cleaned = name.normalize("NFC").replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim();
    return /^\.*$/.test(cleaned) ? "_" : cleaned;
}

/** Whether `full` is below the folder `root`, both resolved the same way; the folder itself is not inside. */
function isInside(root: string, full: string): boolean {
    return full.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** The music folder joined with each name made safe; the result is always inside the music folder. */
export function pathInMusicFolder(musicPath: string, ...names: string[]): string {
    return joinInside(path.resolve(musicPath), names.map(safePathPart));
}

function joinInside(root: string, parts: string[]): string {
    const full = path.join(root, ...parts);
    if (!isInside(root, full)) {
        throw new Error(`Download path escapes the music folder: ${full}`);
    }
    return full;
}

/** The key two places, or two names in one folder, share when they differ only in case or Unicode form. */
export const placeKey = (place: string) => place.normalize("NFC").toLowerCase();

/**
 * As `pathInMusicFolder`, but each name takes the folder (or, last, the file) already there whose name differs only in
 * case or Unicode form, so one song asked for as "Low" and "LOW" has one place. Links are followed. Of several folder
 * variants, the first holding the next name wins; otherwise, and for the file, the exact name, then sort order.
 */
export async function placeInMusicFolder(musicPath: string, ...names: string[]): Promise<string> {
    const root = path.resolve(musicPath);
    return joinInside(root, await spellAsThere(root, names.map(safePathPart)));
}

async function spellAsThere(dir: string, names: string[]): Promise<string[]> {
    const [name, ...rest] = names;
    if (name === undefined) return [];
    const variants = await variantsIn(dir, name, rest.length > 0);
    let pick = variants[0] ?? name;
    if (rest.length > 0 && variants.length > 1) {
        for (const variant of variants) {
            if ((await variantsIn(path.join(dir, variant), rest[0], rest.length > 1)).length > 0) {
                pick = variant;
                break;
            }
        }
    }
    return [pick, ...(await spellAsThere(path.join(dir, pick), rest))];
}

/** The folders (or files) in `dir` named `name` but for case or Unicode form: the exact name first, then sort order. */
async function variantsIn(dir: string, name: string, folder: boolean): Promise<string[]> {
    const same = (await fs.readdir(dir).catch((): string[] => [])).filter((entry) => placeKey(entry) === placeKey(name));
    const isFolder = await Promise.all(
        same.map((entry) => fs.stat(path.join(dir, entry)).then((stat) => stat.isDirectory(), () => null)),
    );
    return same
        .filter((_, i) => isFolder[i] === folder)
        .sort((a, b) => (a === name ? -1 : b === name ? 1 : a < b ? -1 : a > b ? 1 : 0));
}

/** What a removal did with the paths given: `gone` are no longer there (removed now or already gone); `failed` an
 * error kept in place (an unreadable music folder or file, a failed remove), worth trying again. A path in neither
 * is really outside the music folder and is never removed. */
export interface Removal {
    gone: string[];
    failed: string[];
}

/** Removes each file whose folder and real path are both inside the music folder's real path, and the folders that
 * leaves empty, up to the music folder. A link is removed, never its target. A file reached through a link to
 * elsewhere is left and logged; a file already gone is skipped. An empty music folder is an unmounted drive, as the
 * scan reads it: every path fails. Never throws. */
export async function removeFromMusicFolder(musicPath: string, files: string[]): Promise<Removal> {
    const root = await mountedRealPath(musicPath).catch((e: Error) => {
        logger.warn(`Could not read the music folder ${musicPath}: ${e.message}; left ${files.length} file(s) in place`);
        return null;
    });
    if (!root) return { gone: [], failed: [...files] };
    const gone: string[] = [];
    const failed: string[] = [];
    for (const file of files) {
        const real = await Promise.all([fs.realpath(path.dirname(file)), fs.realpath(file)]).catch(
            (e: NodeJS.ErrnoException) => {
                if (e.code === "ENOENT") {
                    gone.push(file);
                } else {
                    logger.warn(`Could not read ${file}: ${e.message}`);
                    failed.push(file);
                }
                return null;
            },
        );
        if (!real) continue;
        const [folder, target] = real;
        if (!isInside(root, folder) || !isInside(root, target)) {
            logger.warn(`Left ${file}: it is really at ${target}, outside the music folder`);
            continue;
        }
        const entry = path.join(folder, path.basename(file));
        const removed = await fs.rm(entry, { force: true }).then(
            () => true,
            (e) => (logger.warn(`Could not remove ${entry}: ${e.message}`), false),
        );
        if (!removed) {
            failed.push(file);
            continue;
        }
        gone.push(file);
        for (let dir = folder; isInside(root, dir); dir = path.dirname(dir)) {
            if ((await fs.readdir(dir).catch(() => ["?"])).length > 0) break;
            await fs.rmdir(dir).catch(() => {});
        }
    }
    return { gone, failed };
}

/** The music folder's real path; rejects when it cannot be read or is empty. */
async function mountedRealPath(musicPath: string): Promise<string> {
    const real = await fs.realpath(musicPath);
    if ((await fs.readdir(real)).length === 0) throw new Error("it is empty");
    return real;
}
