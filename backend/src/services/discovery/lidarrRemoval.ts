/**
 * Discover's deletes from Lidarr. An album's files go only when Discover's own records name it (the Lidarr album id
 * Discover got back, or the MusicBrainz id it asked for) and nothing the user's library holds, the user liked or the
 * user requested, and no other listener's Discover week holds it. A week holds an album by Lidarr id, release-group
 * id, or artist and title (a download of it that still holds its album, or an ACTIVE suggestion of it while that week
 * runs, is its listener's newest completed week under 8 days old, or the suggestion is newer than the stuck-week
 * limit); the artist's tag plays no part, as one album delete never removes the artist. A kept album is unmonitored
 * only when no active job not carried by Soulseek wants it; one another week's download holds stays watched unless
 * every holder is such a Soulseek job. `otherWeekKeeps` gives the same keep to the Soulseek delete path. A whole
 * artist goes only while it carries Discover's tag and every album with files is Discover's.
 */

import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { lidarrService } from "../lidarr";
import { LidarrSettingsUnreadable } from "../../utils/errors";
import * as downloadJobs from "../downloads/jobs";
import { LIBRARY_LOCATION } from "../libraryFilters";
import { artistNamed } from "../artistIdentity";
import { couldBeArtist, sameArtist, sameName } from "./discoverEvidence";
import { RUNNING_BATCH_STATUSES, STUCK_WEEK_LIMIT_MS } from "./optimisticBatchUpdate";
import type { LidarrAlbum, LidarrArtist } from "../../types/lidarr";

/**
 * What names the album being removed, beyond the id Lidarr was asked about: its title and the artist's MusicBrainz id
 * (null when known by name only), so no caller falls back to name-only matching by leaving the id out. `weekOf` is the
 * listener whose week is being cleared: that listener's own jobs and suggestions hold nothing. Left out, every
 * listener's week counts.
 */
export type RemovalNames = { rgMbids?: string[]; weekOf?: string } & (
    | { artistName?: undefined; albumTitle?: undefined; artistMbid?: undefined }
    | { artistName: string; albumTitle: string; artistMbid: string | null }
);

/**
 * Whether the library holds the album, by any release-group id the caller knows or by artist (sameArtist: a namesake
 * under another MusicBrainz id is not this artist) and title with case and accents ignored.
 */
async function libraryHolds(rgMbids: string[], names: RemovalNames): Promise<boolean> {
    const byId = await prisma.album.findFirst({
        where: { location: LIBRARY_LOCATION, rgMbid: { in: rgMbids } },
        select: { id: true },
    });
    if (byId || !names.artistName) return byId !== null;
    const { artistName, artistMbid, albumTitle } = names;
    const ofArtist = await prisma.album.findMany({
        where: { location: LIBRARY_LOCATION, artist: artistNamed(artistName) },
        select: { title: true, artist: { select: { mbid: true } } },
    });
    // The artist row is one per name, so a namesake's albums come back with it.
    return ofArtist.some((a) => sameName(a.title, albumTitle) && sameArtist({ artistMbid: a.artist.mbid, artistName }, { artistMbid, artistName }));
}

/** An album's artist and title, with the artist's MusicBrainz id (null when known by name only). */
interface AlbumNames {
    artistName: string;
    albumTitle: string;
    artistMbid: string | null;
}

/**
 * What Kima's records can name a Lidarr album by: the Lidarr id Discover got back when it added it, MusicBrainz ids,
 * and, when the caller knows them, its artist and title (how another week's record names it with no id or another).
 */
export interface AlbumKeys {
    lidarrAlbumIds: number[];
    rgMbids: string[];
    names?: AlbumNames;
}

/** Whether a record's artist and title are the keys' names (`sameName`; `sameArtist` tells a namesake apart). */
const namedBy = (keys: AlbumKeys, record: { artistName?: unknown; albumTitle?: unknown; artistMbid: string | null }): boolean =>
    !!keys.names &&
    typeof record.artistName === "string" &&
    typeof record.albumTitle === "string" &&
    sameName(record.albumTitle, keys.names.albumTitle) &&
    sameArtist({ artistMbid: record.artistMbid, artistName: record.artistName }, keys.names);

/** A Lidarr album's own keys: its id and, when Lidarr has one, its MusicBrainz id. */
const keysOf = (album: { id: number; foreignAlbumId?: string }): AlbumKeys => ({
    lidarrAlbumIds: [album.id],
    rgMbids: album.foreignAlbumId ? [album.foreignAlbumId] : [],
});

/** Suggestions that carry any of these keys. */
const suggestionWithKeys = (keys: AlbumKeys) => ({
    OR: [{ lidarrAlbumId: { in: keys.lidarrAlbumIds } }, { rgMbid: { in: keys.rgMbids } }],
});

/** Download jobs that carry any of these keys. */
const jobWithKeys = (keys: AlbumKeys) => ({
    OR: [{ lidarrAlbumId: { in: keys.lidarrAlbumIds } }, { targetMbid: { in: keys.rgMbids } }],
});

/**
 * Which Lidarr albums Discover's own records name, by Lidarr id or by the MusicBrainz id Discover asked for: a
 * suggestion, or a Discover download job. A placeholder id from untagged files never matches Lidarr's.
 */
async function discoverNamed(keys: AlbumKeys): Promise<(album: { id: number; foreignAlbumId?: string }) => boolean> {
    const [albums, jobs] = await Promise.all([
        prisma.discoveryAlbum.findMany({
            where: suggestionWithKeys(keys),
            select: { lidarrAlbumId: true, rgMbid: true },
        }),
        prisma.downloadJob.findMany({
            where: { ...jobWithKeys(keys), discoveryBatchId: { not: null } },
            select: { lidarrAlbumId: true, targetMbid: true },
        }),
    ]);
    const ids = new Set([...albums.map((a) => a.lidarrAlbumId), ...jobs.map((j) => j.lidarrAlbumId)]);
    const mbids = new Set([...albums.map((a) => a.rgMbid), ...jobs.map((j) => j.targetMbid)]);
    return (album) => ids.has(album.id) || (!!album.foreignAlbumId && mbids.has(album.foreignAlbumId));
}

/**
 * Whether a listener has made any of these albums theirs, by Lidarr id or MusicBrainz id: marked as theirs (a scan, a
 * like, a repair), a liked or moved suggestion, or their own download request. Any one keeps Discover off the files.
 */
async function listenerClaims(keys: AlbumKeys): Promise<boolean> {
    const [owned, liked, requests] = await Promise.all([
        prisma.ownedAlbum.findFirst({ where: { rgMbid: { in: keys.rgMbids } }, select: { rgMbid: true } }),
        prisma.discoveryAlbum.findFirst({
            where: { ...suggestionWithKeys(keys), status: { in: ["LIKED", "MOVED"] } },
            select: { id: true },
        }),
        prisma.downloadJob.findMany({
            where: { ...jobWithKeys(keys), discoveryBatchId: null },
            select: { metadata: true },
        }),
    ]);
    const ownRequest = requests.some((j) => (j.metadata as { downloadType?: string } | null)?.downloadType !== "discovery");
    return !!owned || !!liked || ownRequest;
}

const HELD_BY_WEEK = "Another Discover week holds this album";
const SUGGESTED_BY_WEEK = "Another listener's Discover week suggests this album";

/** Whether a keep reason is another listener's week holding the album, which clearing again cannot change. */
export const isWeekKeep = (reason: string): boolean => reason === HELD_BY_WEEK || reason === SUGGESTED_BY_WEEK;

/**
 * The downloads of other listeners' Discover weeks that still hold the album (`findHoldingDiscoverAlbums`), by Lidarr
 * id, release-group id, or the artist and title in the job's metadata. `weekOf`'s own jobs do not count.
 */
async function otherWeekHolders(keys: AlbumKeys, weekOf: string | undefined): Promise<downloadJobs.DiscoverHold[]> {
    const holding = await downloadJobs.findHoldingDiscoverAlbums();
    return holding.filter(
        (j) =>
            j.userId !== weekOf &&
            ((j.lidarrAlbumId !== null && keys.lidarrAlbumIds.includes(j.lidarrAlbumId)) ||
                (j.targetMbid !== null && keys.rgMbids.includes(j.targetMbid)) ||
                namedBy(keys, { ...(j.metadata as { artistName?: unknown; albumTitle?: unknown } | null), artistMbid: j.artistMbid })),
    );
}

/** Why Discover keeps an album, and whether Lidarr keeps watching it (a holding download still wants it). */
type Keep = { reason: string; watched: boolean };

/** Why Discover must keep this Lidarr album, or null when it is Discover's to delete. */
async function keepReason(
    album: { id: number; foreignAlbumId?: string },
    claimKeys: AlbumKeys,
    names: RemovalNames,
): Promise<Keep | null> {
    const unwatched = (reason: string): Keep => ({ reason, watched: false });
    if (!(await discoverNamed(keysOf(album)))(album)) return unwatched("Kima has no record of Discover fetching this album");
    const held = await weekHolds(claimKeys, names.weekOf);
    if (held) return held;
    if (await listenerClaims(claimKeys)) return unwatched("A listener has made this album theirs");
    if (await libraryHolds(claimKeys.rgMbids, names)) return unwatched("The library holds this album");
    const suggested = await weekSuggests(claimKeys, names.weekOf);
    return suggested ? unwatched(suggested) : null;
}

async function weekHolds(keys: AlbumKeys, weekOf: string | undefined): Promise<Keep | null> {
    const holders = await otherWeekHolders(keys, weekOf);
    // A settled holder in a running week keeps the album watched; an active one Soulseek carries no longer wants it.
    const wanting = holders.filter((j) => !(downloadJobs.isActive(j.status) && downloadJobs.isCarriedBySoulseek(j)));
    return holders.length > 0 ? { reason: HELD_BY_WEEK, watched: wanting.length > 0 } : null;
}

// A week and a day, so a playlist is held until the next one has had time to replace it (Kevin, 2026-12-06).
const LIVE_WEEK_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * Whether one of these suggestions was made in a week still running, or in its listener's newest week, completed and
 * begun under 8 days ago (a playlist they can still be playing). A week is the listener's batch with that `weekStart`.
 * Narrower than what `resolveViewWeek` shows as current, by Kevin's ruling (2026-12-06).
 */
async function anyInLiveWeek(suggestions: { userId: string; weekStartDate: Date }[]): Promise<boolean> {
    const earliest = Math.min(...suggestions.map((s) => s.weekStartDate.getTime()));
    const batches = await prisma.discoveryBatch.findMany({
        where: { userId: { in: suggestions.map((s) => s.userId) }, weekStart: { gte: new Date(earliest) } },
        select: { userId: true, weekStart: true, status: true },
    });
    const liveSince = Date.now() - LIVE_WEEK_MS;
    return suggestions.some((s) => {
        const week = s.weekStartDate.getTime();
        const own = batches.filter((b) => b.userId === s.userId && b.weekStart.getTime() === week);
        if (own.some((b) => RUNNING_BATCH_STATUSES.includes(b.status))) return true;
        const hasNewer = batches.some((b) => b.userId === s.userId && b.weekStart.getTime() > week);
        return !hasNewer && week > liveSince && own.some((b) => b.status === "completed");
    });
}

/**
 * Another listener's ACTIVE suggestion, by Lidarr id, release-group id, or artist and title, keeps the album while it
 * is newer than the stuck-week limit (a null `downloadedAt` is never new) or its week is live (`anyInLiveWeek`); one
 * left by a failed or long-over week keeps none.
 */
async function weekSuggests(keys: AlbumKeys, weekOf: string | undefined): Promise<string | null> {
    const others = await prisma.discoveryAlbum.findMany({
        // The match is written once, below: ids and names (`sameName`) are compared in code, over every ACTIVE row.
        where: { status: "ACTIVE", ...(weekOf ? { userId: { not: weekOf } } : {}) },
        select: {
            userId: true, weekStartDate: true, downloadedAt: true, lidarrAlbumId: true, rgMbid: true,
            artistName: true, albumTitle: true, artistMbid: true,
        },
    });
    const suggestions = others.filter(
        (s) =>
            (s.lidarrAlbumId !== null && keys.lidarrAlbumIds.includes(s.lidarrAlbumId)) ||
            keys.rgMbids.includes(s.rgMbid) ||
            namedBy(keys, s),
    );
    const newerThan = Date.now() - STUCK_WEEK_LIMIT_MS;
    const isOld = (s: { downloadedAt: Date | null }) => !s.downloadedAt || s.downloadedAt.getTime() <= newerThan;
    const old = suggestions.filter(isOld);
    const anyNew = old.length < suggestions.length;
    if (!anyNew && old.length === 0) return null;
    const kept = anyNew || (await anyInLiveWeek(old));
    return kept ? SUGGESTED_BY_WEEK : null;
}

/**
 * Why another listener's Discover week keeps an album Discover would delete from disk itself (no Lidarr id): a download
 * that still holds it, or an ACTIVE suggestion of it (see `weekSuggests`), matched by the keys the Lidarr path uses.
 * `weekOf` is the listener whose week is cleared; left out, every listener counts. Null when none does.
 */
export async function otherWeekKeeps(keys: AlbumKeys, weekOf?: string): Promise<string | null> {
    return (await weekHolds(keys, weekOf))?.reason ?? (await weekSuggests(keys, weekOf));
}

/**
 * Lets Lidarr stop watching a kept album once no active job not carried by Soulseek wants it (the rule `releaseAlbum`
 * uses). A job added before the recount has it watched again (ticket 121); one created after sends its own watch.
 */
async function unmonitorUnlessWanted(lidarrAlbumId: number, keys: AlbumKeys): Promise<void> {
    const wanted = jobWithKeys(keys);
    if ((await downloadJobs.countStillWanted(wanted)) > 0) return;
    await lidarrService.unmonitorAlbum(lidarrAlbumId);
    if ((await downloadJobs.countStillWanted(wanted)) > 0) await lidarrService.monitorAlbum(lidarrAlbumId);
}

/**
 * Puts Discover's tag back on the artist of an album Discover is about to delete, when an earlier cleanup took it off
 * and the artist is Discover's, so the artist run can remove it later. Best effort.
 */
async function restoreArtistTag(album: LidarrAlbum): Promise<void> {
    try {
        const [artist, tagId] = await Promise.all([
            lidarrService.getArtistById(album.artistId),
            lidarrService.getOrCreateDiscoveryTag(),
        ]);
        if (artist && tagId !== null) await ensureDiscoverTag(artist, tagId);
    } catch (error: any) {
        logger.debug(`[Discover] Discover's tag not checked for "${album.title}": ${error?.message}`);
    }
}

/**
 * What Lidarr did with a Discover album, in words a listener can be shown. `reason` says why Lidarr did not delete it
 * (null when it did). `gone` marks an album Lidarr no longer has.
 */
export interface LidarrRemovalResult {
    removed: boolean;
    reason: string | null;
    gone?: true;
}

/** A fault from a call to Lidarr, told apart from Kima's own (a database error) in `removeDiscoveryAlbum`. */
class LidarrFault extends Error {
    constructor(cause: unknown) {
        super((cause as { message?: string } | null)?.message || "Lidarr gave no message", { cause });
    }
}

/** A call to Lidarr whose failure is Lidarr's; unreadable settings keep their own error. */
const ofLidarr = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
        return await call();
    } catch (error) {
        throw error instanceof LidarrSettingsUnreadable ? error : new LidarrFault(error);
    }
};

// Delete a Discover album and its files. Anything that fails the identity check is only unmonitored. Returns what
// happened, so a caller can keep the album where Lidarr did not delete it; an album Lidarr no longer has is not
// removed, as its files may still be on disk, and says so with `gone`.
export async function removeDiscoveryAlbum(
    lidarrAlbumId: number,
    rgMbid: string,
    names: RemovalNames = {}
): Promise<LidarrRemovalResult> {
    try {
        if (!(await ofLidarr(() => lidarrService.isEnabled()))) {
            return { removed: false, reason: "Lidarr is turned off" };
        }

        const album = await ofLidarr(() => lidarrService.getAlbum(lidarrAlbumId));
        if (!album) {
            return {
                removed: false,
                gone: true,
                reason: "Lidarr no longer knows this album, so its files may still be on disk; delete them by hand",
            };
        }

        // Lidarr's own id joins the caller's: untagged files leave Kima a placeholder where Lidarr has the real one.
        const own = keysOf(album);
        const claimKeys: AlbumKeys = {
            lidarrAlbumIds: own.lidarrAlbumIds,
            rgMbids: [...new Set([rgMbid, ...(names.rgMbids ?? []), ...own.rgMbids])],
            ...(names.artistName ? { names: { artistName: names.artistName, albumTitle: names.albumTitle, artistMbid: names.artistMbid } } : {}),
        };
        const kept = await keepReason(album, claimKeys, names);

        if (kept) {
            logger.warn(`[Discover] Keeping Lidarr files for "${album.title}" (${lidarrAlbumId}): ${kept.reason}`);
            if (!kept.watched) await unmonitorUnlessWanted(lidarrAlbumId, claimKeys);
            return { removed: false, reason: kept.reason };
        }

        await restoreArtistTag(album);
        await ofLidarr(() => lidarrService.deleteAlbumById(lidarrAlbumId, true));
        return { removed: true, reason: null };
    } catch (error: any) {
        const message = error?.message || "Kima gave no message";
        logger.warn(`[Discover] Lidarr album ${lidarrAlbumId} not removed: ${message}`);
        if (error instanceof LidarrSettingsUnreadable) return { removed: false, reason: message };
        if (error instanceof LidarrFault) {
            return { removed: false, reason: `Lidarr could not be reached or answered with an error: ${message}` };
        }
        return { removed: false, reason: `Kima could not check this album: ${message}` };
    }
}

/**
 * Whether a listener kept a suggestion of this Lidarr artist (LIKED or MOVED): by MusicBrainz id, or by name only when
 * the suggestion's artist id is missing or a `temp-` placeholder. A real id for another artist is a namesake.
 */
async function keptSuggestion(mbid: string, artistName: string): Promise<boolean> {
    const kept = await prisma.discoveryAlbum.findMany({
        where: { status: { in: ["LIKED", "MOVED"] }, ...couldBeArtist(mbid) },
        select: { artistMbid: true, artistName: true },
    });
    return kept.some((r) => sameArtist(r, { artistMbid: mbid, artistName }));
}

/**
 * Whether another current suggestion still needs Discover's tag on this Lidarr artist: by its MusicBrainz id, or, when
 * its artist id is missing or a `temp-` placeholder, its name. `kept` is the suggestion being kept.
 */
export async function otherSuggestionNeedsTag(
    kept: { id: string; artistMbid: string | null; artistName: string },
    artist: { foreignArtistId?: string; artistName?: string } | null,
): Promise<boolean> {
    const identity = { artistMbid: artist?.foreignArtistId ?? kept.artistMbid, artistName: artist?.artistName ?? kept.artistName };
    const others = await prisma.discoveryAlbum.findMany({
        where: { status: "ACTIVE", id: { not: kept.id } },
        select: { artistMbid: true, artistName: true },
    });
    return others.some((o) => sameArtist(o, identity));
}

// Whose a Lidarr artist is by Kima's records: "theirs" when a listener liked, holds or asked for any of its albums (a
// request still downloading included); "discover" when it has files and every album with files is one Discover's
// records name; "unsure" otherwise, including no files. `albums` is what Lidarr listed, when read, each with its file
// count (`withFileCounts`).
async function artistOwner(
    artist: LidarrArtist,
): Promise<{ owner: "theirs" | "discover" | "unsure"; albums: LidarrAlbum[] }> {
    const mbid = artist.foreignArtistId;
    if (mbid) {
        const [liked, library, owned, openRequest] = await Promise.all([
            keptSuggestion(mbid, artist.artistName),
            prisma.album.findFirst({
                where: { artist: { mbid }, location: LIBRARY_LOCATION },
                select: { id: true },
            }),
            // Discover albums are no one's, so any ownership record under the artist is a listener's.
            prisma.ownedAlbum.findFirst({ where: { artist: { mbid } }, select: { rgMbid: true } }),
            prisma.downloadJob.findFirst({
                where: { artistMbid: mbid, discoveryBatchId: null, status: { in: downloadJobs.ACTIVE_STATUSES } },
                select: { id: true },
            }),
        ]);
        if (liked || library || owned || openRequest) return { owner: "theirs", albums: [] };
    }
    const albums = await withFileCounts(artist.id, await lidarrService.getAlbumsByArtistId(artist.id));
    const filed = albums.filter((a) => (a.statistics?.trackFileCount ?? 0) > 0);
    if (filed.length === 0) return { owner: "unsure", albums };
    const keys: AlbumKeys = { lidarrAlbumIds: filed.map((a) => a.id), rgMbids: filed.map((a) => a.foreignAlbumId) };
    if (await listenerClaims(keys)) return { owner: "theirs", albums };
    const named = await discoverNamed(keys);
    return { owner: filed.every(named) ? "discover" : "unsure", albums };
}

/**
 * Lidarr's albums, each with a file count: its album listing can leave the count out, so Lidarr is asked once for the
 * artist's files. Errors throw: an album whose files cannot be counted may hold some, so nothing is decided on a guess.
 */
async function withFileCounts(artistId: number, albums: LidarrAlbum[]): Promise<LidarrAlbum[]> {
    if (albums.every((album) => typeof album.statistics?.trackFileCount === "number")) return albums;
    const files = await lidarrService.getTrackFileCountsByArtist(artistId);
    return albums.map((album) =>
        typeof album.statistics?.trackFileCount === "number"
            ? album
            : ({ ...album, statistics: { ...album.statistics, trackFileCount: files.get(album.id) ?? 0 } } as LidarrAlbum),
    );
}

// Makes sure an artist carries Discover's tag, putting it back when an earlier cleanup took it off and Kima's records
// show the artist is Discover's (`artistOwner`); only Kima tags artists, so a missing tag there is Kima's own mistake.
// The artist passed in is never changed; the outcome is the answer: "refused" when Lidarr would not take the tag.
export async function ensureDiscoverTag(
    artist: LidarrArtist,
    tagId: number,
): Promise<"tagged" | "not Discover's" | "refused"> {
    if (artist.tags?.includes(tagId)) return "tagged";
    if ((await artistOwner(artist)).owner !== "discover") return "not Discover's";
    if (!(await lidarrService.addTagsToArtist(artist.id, [tagId]))) return "refused";
    logger.info(`[Discover] Put Discover's tag back on ${artist.artistName} in Lidarr`);
    return "tagged";
}

// "delete" only for a Discover-tagged artist whose every album with files was fetched by Discover and claimed by no
// listener, with nothing in the library or liked; "forget" for one with no files (Lidarr drops it, folder untouched);
// "theirs" when a listener has made it theirs (the tag comes off); "unsure" when Kima cannot tell (artist and tag
// stay); "in use" while a current suggestion or Discover batch holds one of its albums (they stay for a later clear).
export async function discoveryArtistVerdict(
    artist: LidarrArtist,
): Promise<"delete" | "forget" | "theirs" | "unsure" | "in use"> {
    const tagId = await lidarrService.getOrCreateDiscoveryTag();
    const mbid = artist.foreignArtistId;
    if (tagId === null || !artist.tags?.includes(tagId) || !mbid) return "unsure";

    const { owner, albums } = await artistOwner(artist);
    if (owner === "theirs") return "theirs";
    const withFiles = albums.filter((a) => (a.statistics?.trackFileCount ?? 0) > 0).map((a) => a.foreignAlbumId);
    // By artist id, by album, or by name: an album still downloading has no files in Lidarr yet, and a suggestion's
    // artist id can be missing or a `temp-` placeholder, the only case where its name stands in for it. A suggestion
    // with a real artist id for another artist is a namesake and holds nothing.
    const [current, running] = await Promise.all([
        prisma.discoveryAlbum.findMany({
            where: { status: "ACTIVE" },
            select: { artistMbid: true, rgMbid: true, artistName: true },
        }),
        downloadJobs.findHoldingDiscoverAlbums(),
    ]);
    const names = (artistMbid: string | null, album: string | null, name: unknown) =>
        sameArtist({ artistMbid, artistName: typeof name === "string" ? name : null }, { artistMbid: mbid, artistName: artist.artistName }) ||
        (album !== null && withFiles.includes(album));
    if (
        current.some((r) => names(r.artistMbid, r.rgMbid, r.artistName)) ||
        running.some((j) => names(j.artistMbid, j.targetMbid, (j.metadata as { artistName?: unknown } | null)?.artistName))
    ) {
        return "in use";
    }
    if (owner === "discover") return "delete";

    // Nothing to delete: Lidarr forgets the artist and leaves its folder, which may hold files it does not track. A
    // listener's open request already made the artist "theirs".
    if (withFiles.length === 0) return "forget";
    return "unsure";
}

// Forget Discover's finished downloads of an artist Lidarr just deleted, so no clear reports its albums again. Only
// downloads Lidarr fetched (a recorded Lidarr album id) go, and not one whose album Kima scanned: that album's files
// are still Kima's to clear. A failure is logged, as the artist is already gone. A record with the artist's MusicBrainz
// id is its; one with no real id is, when its artist name is the artist's (sameArtist).
async function forgetArtistDownloads(artist: LidarrArtist): Promise<void> {
    try {
        const candidates = await prisma.downloadJob.findMany({
            where: {
                ...couldBeArtist(artist.foreignArtistId),
                discoveryBatchId: { not: null },
                lidarrAlbumId: { not: null },
                status: { notIn: downloadJobs.ACTIVE_STATUSES },
            },
            select: { id: true, targetMbid: true, artistMbid: true, metadata: true },
        });
        // A record with no real artist id names the artist only by name.
        const lidarrIdentity = { artistMbid: artist.foreignArtistId, artistName: artist.artistName };
        const jobs = candidates.filter((j) => {
            const name = (j.metadata as { artistName?: unknown } | null)?.artistName;
            return sameArtist({ artistMbid: j.artistMbid, artistName: typeof name === "string" ? name : null }, lidarrIdentity);
        });
        const scanned = new Set(
            (await prisma.album.findMany({ where: { rgMbid: { in: jobs.flatMap((j) => (j.targetMbid ? [j.targetMbid] : [])) } }, select: { rgMbid: true } })).map((a) => a.rgMbid),
        );
        await downloadJobs.remove(jobs.filter((j) => !j.targetMbid || !scanned.has(j.targetMbid)));
    } catch (error: any) {
        logger.warn(`[Discover] Removed ${artist.artistName} from Lidarr but kept its download records: ${error.message}`);
    }
}

/** What one artist's removal came to: Lidarr refusing or not answering is a failure, never a keep. */
export type ArtistRemoval = { outcome: "removed" } | { outcome: "kept" } | { outcome: "failed"; reason: string };

/**
 * Delete a Discover artist with its files when the verdict allows, then Discover's finished download records of the
 * artist. A listener's artist loses the tag and stays in Lidarr; when Kima cannot tell, artist and tag stay.
 */
export async function removeDiscoveryArtist(artist: LidarrArtist): Promise<ArtistRemoval> {
    try {
        const verdict = await discoveryArtistVerdict(artist);
        if (verdict === "in use") {
            logger.debug(`[Discover] ${artist.artistName} is in a current Discover week; left for a later clear`);
            return { outcome: "kept" };
        }
        if (verdict === "theirs" || verdict === "unsure") {
            if (verdict === "theirs" && artist.foreignArtistId) await lidarrService.removeDiscoveryTagByMbid(artist.foreignArtistId);
            logger.debug(`[Discover] Keeping ${artist.artistName} in Lidarr (${verdict === "theirs" ? "a listener's" : "not provably Discover's"})`);
            return { outcome: "kept" };
        }
        const result = await lidarrService.deleteArtistById(artist.id, verdict === "delete");
        if (result.success) {
            await forgetArtistDownloads(artist);
            return { outcome: "removed" };
        }
        logger.warn(`[Discover] Lidarr did not remove artist ${artist.artistName}: ${result.message}`);
        return { outcome: "failed", reason: result.message };
    } catch (error: any) {
        logger.warn(`[Discover] Lidarr artist ${artist.artistName} not removed: ${error.message}`);
        return { outcome: "failed", reason: error.message };
    }
}
