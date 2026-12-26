/**
 * The one-time pass that gives every stored cover value a version, so that afterwards no stored value is unversioned
 * and every address clients are sent can be kept for good. A value names its file (`native:albums/<id>.jpg`); the pass
 * reads the file once per value and stores `native:albums/<id>.jpg?v=<version>` in every column that held it: album
 * covers, a person's album cover, artist pictures. Audiobooks get the version of their cached cover on their own
 * `coverVersion` column. An album cover that sits in the covers folder itself (`native:<id>.jpg`) is filed under
 * `albums/` with the rest (the file moved, the value rewritten to match), unless a cover of that name already stands
 * there, and then the value keeps its place and is only versioned.
 *
 * A value whose file is missing, or leads out of the covers folder, is left as it is (an unversioned address keeps
 * working); it does not keep the marker from being set. A trouble with a value, or a stop (shutdown), keeps the marker
 * unset so the next start finishes. A file a versioned value names is never read again. A new install has no settings
 * row yet and no old values, so it skips the pass.
 *
 * `rewriteCoverValues` is the other writer of versions on stored values: the format repair uses it for a file it
 * converts, and for a JPEG whose stored version is not the file's (a conversion whose database write failed).
 * `storedVersions` lists the versions the stored values carry, so that repair reads only the files a version names.
 */

import fs from "fs";
import path from "path";
import { logger } from "../utils/logger";
import { getSystemSettings, saveSystemSettings } from "../utils/systemSettings";
import { prisma } from "../utils/db";
import { coverAddressWhere, coversBasePath, dropResizedCopies, parseStoredCover, resolveInCoversDir, storedCoverValue, versionOfFile } from "./imageStorage";
import type { StopCheck } from "../utils/stopCheck";
import { dropPickedCovers } from "./mixes/radioRow";
import { notePictureChange, rewritePictureColumn, shownPicture, flushShownChanges } from "./shownChanges";

export interface CoverVersionResult {
    /** Stored values (each distinct address once) that carry a version now. */
    versioned: number;
    /** Root-folder album covers filed under `albums/`. */
    moved: number;
    /** Values left unversioned because their file is missing or outside the covers folder. */
    missing: number;
    /** Audiobooks given the version of their cached cover. */
    audiobooks: number;
    /** Values or books that could not be written. */
    failed: number;
    /** The pass ended early because the server is shutting down. */
    stopped: boolean;
}

/** What each kind of row stores: the picture found for it, and the person's own, both as stored cover addresses. */
const PICTURES = [
    { model: "album", found: "coverUrl", own: "userCoverUrl" },
    { model: "artist", found: "heroUrl", own: "userHeroUrl" },
] as const;

/** The columns that hold a stored cover's address. */
const ADDRESS_COLUMNS = PICTURES.flatMap(({ model, found, own }) => [
    { model, column: found },
    { model, column: own },
]);

type Row = Record<string, string | null>;
interface Rows {
    findMany(args: object): Promise<Row[]>;
    count(args: object): Promise<number>;
    updateMany(args: object): Promise<{ count: number }>;
}
/** The rows of one kind. Their columns are named in `PICTURES`, so one body serves albums and artists. */
const rowsOf = (model: "album" | "artist") => prisma[model] as unknown as Rows;

/** Every distinct value of `column` among the rows matching `where`. */
async function valuesOf(model: "album" | "artist", column: string, where: object): Promise<string[]> {
    const rows = await rowsOf(model).findMany({ where, distinct: [column], select: { [column]: true } });
    return rows.map((row) => row[column]).filter((value): value is string => value !== null);
}

/** Whether any album or artist column stores `value`. */
async function someCoverValue(value: string): Promise<boolean> {
    for (const { model, column } of ADDRESS_COLUMNS) {
        if ((await rowsOf(model).count({ where: { [column]: value } })) > 0) return true;
    }
    return false;
}

// Stores `version` on every value, in any column, that points at the file at `relativePath` (under the covers folder),
// versioned or not; the value may also move to `newRelativePath` when the file did. Answers how many values it wrote.
// With `onlyOtherVersions`, a value with no version, or already `version`, is left as it is.
export async function rewriteCoverValues(
    relativePath: string,
    version: string,
    { newRelativePath = relativePath, onlyOtherVersions = false }: { newRelativePath?: string; onlyOtherVersions?: boolean } = {},
): Promise<number> {
    const value = storedCoverValue(newRelativePath, version);
    const points = (v: string | null) => {
        const cover = parseStoredCover(v);
        if (cover?.relativePath !== relativePath) return false;
        return !onlyOtherVersions || (cover.version !== null && cover.version !== version);
    };
    let written = 0;

    for (const { model, found, own } of PICTURES) {
        const rows = await rowsOf(model).findMany({
            where: { OR: [coverAddressWhere(found, relativePath), coverAddressWhere(own, relativePath)] },
            select: { id: true, [found]: true, [own]: true },
        });
        for (const row of rows) {
            const data: Record<string, string> = {};
            if (points(row[found])) data[found] = value;
            if (points(row[own])) data[own] = value;
            const keys = Object.keys(data).length;
            if (keys === 0) continue;
            // Only where both columns still hold what was read: an address a person set meanwhile stands.
            const stored = await rowsOf(model).updateMany({ where: { id: row.id, [found]: row[found], [own]: row[own] }, data });
            if (stored.count === 0) continue;
            notePictureChange(model, row.id as string, {
                was: shownPicture(row[found], row[own]),
                now: shownPicture(data[found] ?? row[found], data[own] ?? row[own]),
            });
            written += keys;
        }
    }
    return written;
}

/**
 * The versions stored values carry, by the path under the covers folder they name (a value with no version adds none).
 */
export async function storedVersions(): Promise<Map<string, Set<string>>> {
    const found = new Map<string, Set<string>>();
    for (const { model, column } of ADDRESS_COLUMNS) {
        for (const value of await valuesOf(model, column, { [column]: { startsWith: "native:", contains: "?v=" } })) {
            const cover = parseStoredCover(value);
            if (!cover?.version) continue;
            const known = found.get(cover.relativePath) ?? new Set<string>();
            known.add(cover.version);
            found.set(cover.relativePath, known);
        }
    }
    return found;
}

/** Every distinct stored address, in any column, that has no version yet. */
async function unversionedValues(): Promise<string[]> {
    const found = new Set<string>();
    for (const { model, column } of ADDRESS_COLUMNS) {
        // Unversioned, or a root-folder cover (no folder in its name) that is to be filed under albums/ whether
        // versioned or not.
        const where = {
            [column]: { startsWith: "native:" },
            OR: [{ NOT: { [column]: { contains: "?v=" } } }, { NOT: { [column]: { contains: "/" } } }],
        };
        for (const value of await valuesOf(model, column, where)) found.add(value);
    }
    return [...found];
}

/**
 * Writes `to` wherever `from` stands exactly, in every column. Exact matches only: `from` has no version to match
 * loosely.
 */
async function replaceValue(from: string, to: string): Promise<void> {
    for (const { model, column } of ADDRESS_COLUMNS) await rewritePictureColumn(model, column, from, to);
}

/**
 * Files a root-folder album cover (`<name>.jpg` in the covers folder itself) under `albums/`. Answers the path it is
 * under now: `albums/<name>.jpg` when moved, else where it was (a cover of that name already stands in `albums/`).
 */
async function fileUnderAlbums(relativePath: string, file: string): Promise<{ relativePath: string; moved: boolean }> {
    const target = path.join(coversBasePath(), "albums", relativePath);
    if (await fs.promises.access(target).then(() => true, () => false)) return { relativePath, moved: false };
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.rename(file, target);
    // Its smaller copies were made beside the old name; they are of no use there now.
    await dropResizedCopies(file);
    return { relativePath: `albums/${relativePath}`, moved: true };
}

/**
 * Runs the pass unless it has run. Answers null when it did not run (already done, or no settings row yet), else what
 * it did. One value's trouble is counted, not thrown; a failure of the marker save throws, and the caller logs it.
 */
export async function backfillCoverVersionsOnce(stop: StopCheck): Promise<CoverVersionResult | null> {
    try {
        const result = await versionCovers(stop);
        // Drop the day's radio picks before recording the pass done, so a marker save that fails cannot leave them
        // pointing at covers that moved.
        if (result && result.moved > 0) await forgetRadioCoverPicks();
        if (result && !result.stopped && result.failed === 0) await saveSystemSettings({ coverVersionsAddedAt: new Date() });
        return result;
    } finally {
        // The versions the pass stored change the cover ids clients are handed: one change of the library, however many
        // values.
        await flushShownChanges();
    }
}

/** The radio tiles keep their covers' addresses for the day: one picked before its file moved would show nothing. */
async function forgetRadioCoverPicks(): Promise<void> {
    try {
        await dropPickedCovers();
    } catch (err) {
        logger.debug(`[COVER-VERSIONS] Radio covers picked earlier today stay until the day ends: ${(err as Error).message}`);
    }
}

async function versionCovers({ shouldStop }: StopCheck): Promise<CoverVersionResult | null> {
    const settings = await getSystemSettings();
    // No settings row yet is a new install: it stores every cover with a version already.
    if (!settings || settings.coverVersionsAddedAt) return null;

    const result: CoverVersionResult = { versioned: 0, moved: 0, missing: 0, audiobooks: 0, failed: 0, stopped: false };

    for (const value of await unversionedValues()) {
        if (shouldStop?.()) {
            result.stopped = true;
            return result;
        }
        try {
            const cover = parseStoredCover(value);
            const file = cover && resolveInCoversDir(cover.relativePath);
            if (!cover || !file) {
                result.missing++;
                continue;
            }
            const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);
            const rootCover = !cover.relativePath.includes("/") && cover.relativePath.endsWith(".jpg");
            const albumsFile = rootCover ? path.join(coversBasePath(), "albums", cover.relativePath) : null;
            // A crash after the file moved, before the values were rewritten, leaves the value on the old root address.
            const useMoved = rootCover && !(await exists(file)) && albumsFile !== null && (await exists(albumsFile));
            const version = await versionOfFile(useMoved && albumsFile ? albumsFile : file);
            if (!version) {
                result.missing++;
                continue;
            }
            let relativePath = useMoved ? `albums/${cover.relativePath}` : cover.relativePath;
            let movedHere = false;
            // The scanner's old covers sat in the covers folder itself.
            if (rootCover && !useMoved) {
                const filed = await fileUnderAlbums(relativePath, file);
                relativePath = filed.relativePath;
                movedHere = filed.moved;
            }
            try {
                await replaceValue(value, storedCoverValue(relativePath, version));
            } catch (err) {
                // Put the file back only when nothing was rewritten; the next pass recovers any remaining root
                // values from albums/.
                const rewritten = await someCoverValue(storedCoverValue(relativePath, version)).catch((checkError) => {
                    logger.debug(`[COVER-VERSIONS] Could not check the rewrite of ${value}: ${(checkError as Error).message}`);
                    return true;
                });
                if (movedHere && !rewritten) {
                    await fs.promises.rename(path.join(coversBasePath(), relativePath), file);
                }
                throw err;
            }
            result.versioned++;
            if (relativePath !== cover.relativePath) result.moved++;
        } catch (err) {
            result.failed++;
            logger.warn(`[COVER-VERSIONS] Could not version ${value}: ${(err as Error).message}`);
        }
    }

    const books = await prisma.audiobook.findMany({
        where: { localCoverPath: { not: null }, coverVersion: null },
        select: { id: true, localCoverPath: true },
    });
    for (const book of books) {
        if (shouldStop?.()) {
            result.stopped = true;
            return result;
        }
        try {
            const version = book.localCoverPath ? await versionOfFile(book.localCoverPath) : null;
            if (!version) continue; // The cached file is gone; the next sync stores the cover again, with its version.
            await prisma.audiobook.update({ where: { id: book.id }, data: { coverVersion: version } });
            result.audiobooks++;
        } catch (err) {
            result.failed++;
            logger.warn(`[COVER-VERSIONS] Could not version the cover of audiobook ${book.id}: ${(err as Error).message}`);
        }
    }

    return result;
}
