/**
 * Removes downloaded files from the music folder (`removeFromMusicFolder`'s rules: real paths inside the music folder
 * only, a link never followed out) and flags missing every song stored at a path no longer there, through the stage
 * module's `flagMissingFiles`, the move a scan makes. A row is never deleted: a later scan that finds a file at that
 * path clears the flag. The flagged songs' artists are recounted, and the library-changed marker moves when a flagged
 * song was a playable song. A failure after the files are gone is logged, never thrown: the next scan flags the songs
 * instead.
 */
import path from "path";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { type Removal, removeFromMusicFolder } from "../../utils/musicFolderPath";
import { updateArtistCounts } from "../artistCountsService";
import { anySongIsListed, markLibraryChangedQuietly } from "../libraryChanged";
import { flagMissingFiles } from "../stages/stageRecords";

/** Removes the files and flags the songs at the paths now gone. Answers the `Removal`: gone, and failed. */
export async function removeSongFiles(files: string[]): Promise<Removal> {
    const musicPath = config.music.musicPath;
    const removal = await removeFromMusicFolder(musicPath, files);
    if (removal.gone.length === 0) return removal;
    try {
        await flagSongsAt(removal.gone.map((file) => path.relative(musicPath, file)));
    } catch (e: any) {
        logger.warn(`Could not flag the removed files' songs missing; the next scan will: ${e?.message ?? e}`);
    }
    return removal;
}

/** Flags the songs stored at these paths (relative to the music folder, as a scan stores them). */
async function flagSongsAt(filePaths: string[]): Promise<void> {
    const songs = await prisma.track.findMany({
        where: { filePath: { in: filePaths }, missingSince: null },
        select: { id: true, album: { select: { artistId: true } } },
    });
    if (songs.length === 0) return;
    const ids = songs.map((s) => s.id);
    const listed = await anySongIsListed(ids);
    const { flagged } = await flagMissingFiles(ids);
    logger.debug(`Flagged ${flagged} song(s) missing: their files were removed`);
    if (listed) await markLibraryChangedQuietly("removed files' songs flagged missing");
    for (const artistId of new Set(songs.map((s) => s.album.artistId))) {
        await updateArtistCounts(artistId).catch((e) => logger.warn(`Artist counts not updated for ${artistId}:`, e));
    }
}
