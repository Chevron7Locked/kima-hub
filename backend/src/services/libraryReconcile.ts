/**
 * Library reconcile (`delete` mode): retire tracks an earlier scan flagged missing and this scan still cannot find.
 * Every retirement is snapshotted to RemovalLog (with its cache artifacts) before the delete, and a mass disappearance
 * stands the sweep down. A song whose plays would move while a listener's play history is being repaired is left for
 * the next sweep, never waited for; so is a song whose stage records or row another job holds at that moment. A retired
 * song hands its history (plays, likes, playlist places, share links, bookmarks) to the best copy of the same song on
 * its album or, failing that, of the same recording on another library album, a corrupt one included and a Discover one
 * never (the plays of a song nothing takes over are kept, see `library/songHistory`); it leaves every saved queue, or
 * is replaced there by the best copy a person can play (a queue is never pointed at a file that cannot play). A saved
 * mood mix (and the songs it was last served) follows the history copy the same way, and loses a song that has none.
 *
 * Every list of ids goes to the database as one array parameter (`= ANY(${ids}::text[])`): a statement takes at most
 * 32767 bind parameters, and a library that lost a drive can retire more songs than that in one sweep.
 *
 * Locks, in the order every other writer of a song's rows takes them (its stage records, then its row): the sweep takes
 * each with SKIP LOCKED, so it never waits for a job that holds one half of a song and wants the other, and holds them
 * only from just before it moves plays until the commit.
 */
import * as fs from "fs/promises";
import * as path from "path";
import { Prisma } from "@prisma/client";
import { config } from "../config";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { retryOnDeadlock } from "../utils/dbConflict";
import { nodeClock } from "../utils/nodeClock";
import { bestCopyFirst, playableSongSql } from "../utils/playableSong";
import { playlistsHoldingTrackIds, type HeldPlaylist } from "./playlistEvents";
import { deleteSongs } from "./library/albumDelete";
import { carryHistory, holdCopies, recordingCopies, type Replacement } from "./library/songHistory";
import { songsWithBusyPlayHistory } from "./playRecording";
import { entriesOf, hydrateQueue, ON_LIBRARY_ALBUM_LOCATION, type QueueEntry } from "./savedQueue";

interface ReconcileResult {
    /**
     * How many songs were retired. They were flagged missing by an earlier scan, which is when a client stopped
     * listing them, so retiring them changes nothing a client lists and moves no library-changed marker.
     */
    removed: number;
    /** Absolute transcode-cache paths to unlink after the transaction commits. */
    artifacts: string[];
    /** Playlists that held a retired song (their entries went with it): told after the transaction commits. */
    playlists: HeldPlaylist[];
    /**
     * What follows the commit of the retirement (the delete module's: the albums it emptied, their artists' counts).
     */
    settle: () => Promise<void>;
}

const NOTHING_RETIRED: ReconcileResult = { removed: 0, artifacts: [], playlists: [], settle: async () => {} };

/** Cache paths are stored relative (audioStreaming's convention); resolve once, here. */
export function transcodeArtifactPath(cachePath: string): string {
    return path.resolve(config.music.transcodeCachePath, cachePath);
}

/**
 * The sweep stands down when more than this fraction of the library AND at least the floor are gone at once (a
 * missing drive), so a few confirmed-gone tracks still retire in a small library.
 */
const MASS_MISSING_ABORT = 0.10;
const MASS_MISSING_FLOOR = 10;

export async function reconcileDeletedTracks(
    tx: Prisma.TransactionClient,
    scanStartedAt: Date
): Promise<ReconcileResult> {
    const [totalTracks, missingEver] = await Promise.all([
        tx.track.count(),
        tx.track.count({ where: { missingSince: { not: null } } }),
    ]);
    if (totalTracks > 0 && missingEver >= MASS_MISSING_FLOOR && missingEver / totalTracks > MASS_MISSING_ABORT) {
        logger.warn(
            `[RECONCILE] ${missingEver}/${totalTracks} tracks missing at once — mass disappearance looks like a dropped mount, not a deletion; nothing retired`
        );
        return NOTHING_RETIRED;
    }

    // Confirmed gone: flagged by an earlier scan, still absent this one. Files that
    // came back had their flag cleared earlier in this scan; files first missed by
    // this scan carry a stamp newer than scanStartedAt and wait for the next one.
    const flagged = await tx.track.findMany({
        where: { missingSince: { not: null, lt: scanStartedAt } },
        select: {
            id: true,
            filePath: true,
            title: true,
            album: { select: { title: true, artist: { select: { name: true } } } },
        },
    });
    if (flagged.length === 0) return NOTHING_RETIRED;
    const flaggedIds = flagged.map((t) => t.id);

    // What needs no lock is read before any is taken, so they are held for as short a time as they can be.
    const replacements = await findReplacements(tx, flaggedIds);
    const caches = await tx.$queryRaw<Array<{ trackId: string; cachePath: string }>>`
        SELECT "trackId", "cachePath" FROM "TranscodedFile" WHERE "trackId" = ANY(${flaggedIds}::text[])`;

    const missing = await holdSongs(tx, flagged, scanStartedAt);
    if (missing.length === 0) return NOTHING_RETIRED;

    // A song whose plays move to another copy, or are kept when it goes, waits for no repair of its listeners' history
    // (a scan never blocks behind a per-user maintenance job): it stays exactly as it is for the next sweep, and the
    // rest carry on.
    const busy = await songsWithBusyPlayHistory(tx, missing.map((t) => t.id));
    const retiring = missing.filter((t) => !busy.has(t.id));
    const retiringIds = new Set(retiring.map((t) => t.id));
    // The copies that take over are held from here until the commit: a copy deleted between choosing and moving would
    // fail the move on its foreign key, so a copy that has gone since it was chosen is no copy.
    const pairs = await holdCopies(tx, replacements.filter((p) => retiringIds.has(p.gone)));
    if (busy.size > 0) {
        logger.info(`[RECONCILE] ${busy.size} track(s) left for the next sweep: a listener's play history is being repaired`);
    }
    if (retiring.length === 0) return NOTHING_RETIRED;

    const ids = retiring.map((t) => t.id);

    const artifactsByTrack = new Map<string, string[]>();
    for (const c of caches) {
        if (!retiringIds.has(c.trackId)) continue;
        const abs = transcodeArtifactPath(c.cachePath);
        artifactsByTrack.set(c.trackId, [...(artifactsByTrack.get(c.trackId) ?? []), abs]);
    }
    const artifacts = [...artifactsByTrack.values()].flat();

    // Every playlist holding a retiring track changes, whether its place moves to another copy or goes.
    const playlists = await playlistsHoldingTrackIds(tx, ids);

    // A file replaced by another copy of the same song (an album upgraded from mp3 to flac, say) hands its history
    // to the copy before it goes: plays, likes, playlist places, bookmarks and audit choices.
    const replacedBy = await carryHistory(tx, pairs);
    const queueCopy = new Map(pairs.flatMap((p) => (p.queue ? [[p.gone, p.queue] as const] : [])));

    await tx.removalLog.createMany({
        data: retiring.map((t) => ({
            filePath: t.filePath,
            title: t.title,
            artistName: t.album.artist.name,
            albumTitle: t.album.title,
            reason: replacedBy.has(t.id) ? "replaced-by-another-file" : "file-missing-confirmed",
            artifacts: (artifactsByTrack.get(t.id) ?? []).map((p) => ({
                table: "TranscodedFile",
                path: p,
            })),
        })),
    });

    // Soft references first: playback state keeps its queue and the mood lists their songs.
    await updatePlaybackStates(tx, ids, queueCopy);
    await updateMoodMixes(tx, ids, replacedBy);

    // The songs go through the delete module, which takes what names them (their share links) and the albums they
    // leave empty (an album with no song was never listed, so no marker moves), and unnames them in Discover's records
    // without deleting those: a Discover row keeps its user-keep history.
    const deletion = await deleteSongs(ids, { within: tx, detachDiscovery: true, alsoTell: playlists, canWait: false });

    // Then every genre left with no songs goes, library-wide (only when songs were retired).
    await tx.genre.deleteMany({ where: { trackGenres: { none: {} } } });

    logger.info(`[RECONCILE] retired ${deletion.songs} track(s) confirmed gone by consecutive scans`);
    return { removed: deletion.songs, artifacts, playlists, settle: deletion.settle };
}

// Holds the rows of the songs this sweep is about to move plays of and delete, and answers which it holds. A play
// reported for a held song waits on its row, so the listeners and plays read from here are the song's last. Stage
// records first, then the row, both SKIP LOCKED: a song another job holds is left for the next sweep. The condition is
// asked again under the lock: a scan that found the file again meanwhile has cleared the flag, and that song stays.
async function holdSongs<T extends { id: string }>(tx: Prisma.TransactionClient, flagged: T[], scanStartedAt: Date): Promise<T[]> {
    const ids = flagged.map((t) => t.id);
    // Two plain statements, not one with the lock in a subquery: the planner may stop reading a lazily consumed
    // subquery early, and a row it never reached would go unlocked. A song is unavailable when it has more stage
    // records than this transaction managed to lock.
    const lockedStages = await tx.$queryRaw<Array<{ trackId: string }>>`
        SELECT "trackId" FROM "TrackStage" WHERE "trackId" = ANY(${ids}::text[]) ORDER BY "trackId", stage FOR UPDATE SKIP LOCKED`;
    const allStages = await tx.$queryRaw<Array<{ trackId: string; n: number }>>`
        SELECT "trackId", count(*)::int AS n FROM "TrackStage" WHERE "trackId" = ANY(${ids}::text[]) GROUP BY "trackId"`;
    const lockedCount = new Map<string, number>();
    for (const r of lockedStages) lockedCount.set(r.trackId, (lockedCount.get(r.trackId) ?? 0) + 1);
    const unavailable = new Set(allStages.filter((r) => r.n > (lockedCount.get(r.trackId) ?? 0)).map((r) => r.trackId));
    const wanted = ids.filter((id) => !unavailable.has(id));

    const held = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Track"
         WHERE id = ANY(${wanted}::text[]) AND "missingSince" IS NOT NULL AND "missingSince" < ${scanStartedAt}
         ORDER BY id FOR UPDATE SKIP LOCKED`;
    const heldIds = new Set(held.map((r) => r.id));
    if (unavailable.size > 0) {
        logger.info(`[RECONCILE] ${unavailable.size} track(s) left for the next sweep: another job holds their stage records`);
    }
    return flagged.filter((t) => heldIds.has(t.id));
}

// Playback states that name a retiring song. A saved queue loses the song (or takes its playable copy, `movedTo`), and
// the track a state names follows; a state naming the song with no queue to follow names its playable copy, or nothing.
// Another device sees these as changes by the server: `changedBy` is left empty, which every reader shows as "Kima".
async function updatePlaybackStates(tx: Prisma.TransactionClient, retired: string[], movedTo: Map<string, string>): Promise<void> {
    await updateSavedQueues(tx, retired, movedTo);
    const at = new Date();
    // A copy whose album went to Discover since it was chosen is no copy ("Discover is only Discover"): the state
    // naming the retired song then names nothing, as the saved queue does (`updateSavedQueues`).
    const onLibrary = new Set(
        (await tx.track.findMany({ where: { id: { in: [...movedTo.values()] }, ...ON_LIBRARY_ALBUM_LOCATION }, select: { id: true } })).map((t) => t.id),
    );
    const gone = [...movedTo.keys()].filter((id) => onLibrary.has(movedTo.get(id)!));
    const kept = gone.map((id) => movedTo.get(id)!);
    if (gone.length > 0) {
        await tx.$executeRaw`
            UPDATE "PlaybackState" s SET "trackId" = m.kept, "changedBy" = NULL, "updatedAt" = ${nodeClock(at)}
              FROM unnest(${gone}::text[], ${kept}::text[]) AS m(gone, kept)
             WHERE s."trackId" = m.gone`;
    }
    await tx.$executeRaw`
        UPDATE "PlaybackState" SET "trackId" = NULL, "changedBy" = NULL, "updatedAt" = ${nodeClock(at)}
         WHERE "trackId" = ANY(${retired}::text[])`;
}

// A listener's saved mood mix, and the songs served to them for each mood, name songs by id with no foreign key. A song
// another copy took the history of is replaced by that copy in its place (the mix reads its songs again); one with no
// copy goes. A copy already held is kept once, at its first place. A list that held no retired song is not touched.
// `movedTo` is the history copy of each retired song that has one.
async function updateMoodMixes(tx: Prisma.TransactionClient, retired: string[], movedTo: Map<string, string>): Promise<void> {
    const gone = [...movedTo.keys()];
    const kept = gone.map((id) => movedTo.get(id)!);
    const followed = (table: "UserMoodMix" | "UserMoodMemory", column: "trackIds" | "servedTrackIds") => Prisma.sql`
        SELECT COALESCE(array_agg(id ORDER BY first), '{}'::text[])
          FROM (SELECT id, min(pos) AS first
                  FROM (SELECT COALESCE(m.kept, e.id) AS id, e.pos
                          FROM unnest(${Prisma.raw(`"${table}"."${column}"`)}) WITH ORDINALITY AS e(id, pos)
                          LEFT JOIN unnest(${gone}::text[], ${kept}::text[]) AS m(gone, kept) ON m.gone = e.id
                         WHERE m.gone IS NOT NULL OR e.id <> ALL(${retired}::text[])) AS placed
                 GROUP BY id) AS once`;
    await tx.$executeRaw`
        UPDATE "UserMoodMix"
           SET "trackIds" = (${followed("UserMoodMix", "trackIds")}),
               "updatedAt" = ${nodeClock()}
         WHERE "trackIds" && ${retired}::text[]`;
    await tx.$executeRaw`
        UPDATE "UserMoodMemory"
           SET "servedTrackIds" = (${followed("UserMoodMemory", "servedTrackIds")}),
               "updatedAt" = ${nodeClock()}
         WHERE "servedTrackIds" && ${retired}::text[]`;
}

// Brings every saved queue up to date with the retiring songs, so no queue holds an entry that fails at play time. A
// song with a copy is replaced in its place by that copy; one with none is taken out. The saved index keeps pointing at
// the same song; when that song was taken out it points at the next one that remains (the last, when none follows),
// from its start. A queue left with nothing is emptied with its source. Queue rows are locked while read.
async function updateSavedQueues(tx: Prisma.TransactionClient, retired: string[], movedTo: Map<string, string>): Promise<void> {
    const states = await tx.$queryRaw<Array<{ userId: string; queue: unknown; currentIndex: number; trackId: string | null }>>`
        SELECT "userId", queue, "currentIndex", "trackId" FROM "PlaybackState"
         WHERE queue IS NOT NULL
           AND EXISTS (
                 SELECT 1
                   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(queue) = 'array' THEN queue ELSE '[]'::jsonb END) AS entry
                  WHERE entry ->> 'id' = ANY(${retired}::text[]))
         ORDER BY "userId"
           FOR UPDATE`;
    if (states.length === 0) return;

    const gone = new Set(retired);
    const retiredEntry = (entry: unknown): entry is { id: unknown } =>
        typeof entry === "object" && entry !== null && gone.has(String((entry as { id?: unknown }).id));
    const copyIds = new Set<string>();
    for (const { queue } of states) {
        for (const entry of queue as unknown[]) {
            const copy = retiredEntry(entry) ? movedTo.get(String(entry.id)) : undefined;
            if (copy) copyIds.add(copy);
        }
    }
    // Read again with the check a save makes: a copy chosen as a library song whose album went to Discover since is no
    // copy, and a queue is never pointed at a Discover song.
    const described = new Map<string, QueueEntry>((await hydrateQueue([...copyIds], tx, ON_LIBRARY_ALBUM_LOCATION)).map((e) => [e.id, e]));
    // What an entry becomes: itself, or for a retired one its copy, or nothing.
    const becomes = (entry: unknown): unknown[] => {
        if (!retiredEntry(entry)) return [entry];
        const copy = described.get(movedTo.get(String(entry.id)) ?? "");
        return copy ? [copy] : [];
    };

    for (const { userId, queue, currentIndex, trackId } of states) {
        const entries = queue as unknown[];
        const next = entries.flatMap(becomes);
        const current = Math.min(Math.max(currentIndex, 0), entries.length - 1);
        const nextBefore = entries.slice(0, current).flatMap(becomes).length;
        const currentDropped = becomes(entries[current]).length === 0;
        const nextIndex = Math.min(nextBefore, next.length - 1);
        // The state names the current song, so it follows the current song; one that names anything else is left.
        const namesCurrent = trackId !== null && (gone.has(trackId) || entriesOf([entries[current]])[0]?.id === trackId);
        await tx.playbackState.update({
            where: { userId },
            data:
                next.length === 0
                    ? { queue: Prisma.DbNull, queueSource: null, currentIndex: 0, position: 0, changedBy: null, ...(namesCurrent ? { trackId: null } : {}) }
                    : {
                          queue: next as Prisma.InputJsonArray,
                          currentIndex: nextIndex,
                          changedBy: null,
                          ...(currentDropped ? { position: 0 } : {}),
                          ...(namesCurrent ? { trackId: (next[nextIndex] as { id: string }).id } : {}),
                      },
        });
    }
}

// The copies of each retiring track: same album slot first (disc, track number, and title ignoring case or recording
// id), then the same recording id in another slot, then its recording (`recordingMbid`) on another library album.
// Different recording ids are different recordings. A Discover or missing copy is none; a corrupt one is for history
// only. Best: playable, lossless, higher bitrate (`Track.bitrate`, else size over duration; none ranks last), lower id.
async function findReplacements(tx: Prisma.TransactionClient, ids: string[]): Promise<Replacement[]> {
    const gone = await tx.$queryRaw<SlotSong[]>`
        SELECT g.id, g."albumId", g."trackNo", g."discNumber", g.title, g."recordingMbid"
          FROM "Track" g
          JOIN "Album" ga ON ga.id = g."albumId" AND ga.location = 'LIBRARY'
         WHERE g.id = ANY(${ids}::text[])
         ORDER BY g.id`;
    const albums = [...new Set(gone.map((g) => g.albumId))];
    // Each album's live songs are read once, best copy first, and matched to the retiring ones here: an album of songs
    // with no track numbers all share one slot, and joining them in the database pairs every song with every other.
    const kept = await tx.$queryRaw<SlotSong[]>`
        SELECT k.id, k."albumId", k."trackNo", k."discNumber", k.title, k."recordingMbid", (${playableSongSql("k", "ka")}) AS playable
          FROM "Track" k
          JOIN "Album" ka ON ka.id = k."albumId" AND ka.location = 'LIBRARY'
         WHERE k."albumId" = ANY(${albums}::text[])
           AND k."missingSince" IS NULL
         ORDER BY ${bestCopyFirst()}`;
    const pairs = sameAlbumPairs(gone, kept);
    // A song with no copy on its own album follows its recording to a library copy on another album (match by
    // MusicBrainz recording id only; a song with no id follows nothing).
    const found = new Set(pairs.map((p) => p.gone));
    pairs.push(...(await recordingCopies(tx, ids.filter((id) => !found.has(id)), ids)));
    return pairs;
}

interface SlotSong {
    id: string;
    albumId: string;
    trackNo: number;
    discNumber: number | null;
    title: string;
    recordingMbid: string | null;
    playable?: boolean;
}

// A run of live copies in best-first order, and the first of them a person can play.
interface Run {
    all: SlotSong[];
    playable: SlotSong | undefined;
}

// A live song is a copy of a retiring one in its slot (disc and track number) when the recording ids are equal, or
// when either has none and the titles are equal ignoring case; and elsewhere on the album when only the ids are equal.
// Titles go through `toLowerCase`, not SQL: the database lower-cases ASCII only. Songs are indexed by slot and title,
// so one costs its copies, not its album. `live` is best copy first; the result follows `gone`.
function sameAlbumPairs(gone: SlotSong[], live: SlotSong[]): Replacement[] {
    const retiring = new Set(gone.map((g) => g.id));
    const kept = live.filter((k) => !retiring.has(k.id));
    const rank = new Map(kept.map((k, i) => [k.id, i]));
    const add = (index: Map<string, Run>, key: string, song: SlotSong) => {
        const run = index.get(key) ?? { all: [], playable: undefined };
        run.all.push(song);
        if (song.playable && !run.playable) run.playable = song;
        index.set(key, run);
    };
    const slotKey = (s: SlotSong) => `${s.albumId}\0${s.discNumber ?? "-"}\0${s.trackNo}`;
    const titleKey = (s: SlotSong) => `${slotKey(s)}\0${s.title.toLowerCase()}`;
    const byTitle = new Map<string, Run>(); // every live song, by slot and title
    const byBlankTitle = new Map<string, Run>(); // live songs with no recording id, by slot and title
    const byRecording = new Map<string, Run>(); // live songs with a recording id, by slot and id
    const byAlbumRecording = new Map<string, Run>(); // the same, by album and id
    for (const k of kept) {
        add(byTitle, titleKey(k), k);
        if (k.recordingMbid) {
            add(byRecording, `${slotKey(k)}\0${k.recordingMbid}`, k);
            add(byAlbumRecording, `${k.albumId}\0${k.recordingMbid}`, k);
        } else add(byBlankTitle, titleKey(k), k);
    }
    const best = (runs: Array<Run | undefined>, playableOnly: boolean): SlotSong | undefined => {
        let found: SlotSong | undefined;
        for (const run of runs) {
            const song = run && (playableOnly ? run.playable : run.all[0]);
            if (song && (!found || rank.get(song.id)! < rank.get(found.id)!)) found = song;
        }
        return found;
    };
    const pairs: Replacement[] = [];
    for (const g of gone) {
        const inSlot = g.recordingMbid
            ? [byBlankTitle.get(titleKey(g)), byRecording.get(`${slotKey(g)}\0${g.recordingMbid}`)]
            : [byTitle.get(titleKey(g))];
        // The same recording elsewhere on the album, after every copy in the slot.
        const elsewhere = g.recordingMbid
            ? (byAlbumRecording.get(`${g.albumId}\0${g.recordingMbid}`)?.all ?? []).filter((k) => slotKey(k) !== slotKey(g))
            : [];
        const history = best(inSlot, false) ?? elsewhere[0];
        if (!history) continue;
        const queue = best(inSlot, true) ?? elsewhere.find((k) => k.playable);
        pairs.push({ gone: g.id, history: history.id, queue: queue?.id ?? null });
    }
    return pairs;
}

/** Best-effort artifact unlinking after the transaction commits; failures never block a scan. */
async function unlinkArtifacts(artifacts: string[]): Promise<void> {
    for (const p of artifacts) {
        try {
            await fs.rm(p, { force: true });
        } catch (err: any) {
            logger.warn(`[RECONCILE] could not unlink cache artifact ${p}: ${err.message}`);
        }
    }
}

/**
 * The scan's reconcile step. In `delete` mode (default) it retires tracks confirmed gone by consecutive scans in one
 * transaction, then unlinks their transcode artifacts, under the mass-missing guard. In `flag` mode it is inert.
 */
export async function runReconcile(scanStartedAt: Date): Promise<Omit<ReconcileResult, "settle"> & { skipped: boolean }> {
    if (config.music.reconcileMode !== "delete") {
        return { removed: 0, artifacts: [], playlists: [], skipped: true };
    }
    // Retiring hundreds of tracks cascades through plays, stages and embeddings: Prisma's 5 s default would roll
    // the sweep back and fail every scan after it. The enrichment re-run allows the same for its wipe.
    // A deadlock with another job's transaction (the sweep takes its locks without waiting, but the cascade of a delete
    // reaches rows other jobs write) rolls the whole sweep back, so it runs once more.
    const res = await retryOnDeadlock("the library sweep", () =>
        prisma.$transaction((tx) => reconcileDeletedTracks(tx, scanStartedAt), { timeout: 120_000 }),
    );
    await unlinkArtifacts(res.artifacts);
    await res.settle();
    return { removed: res.removed, artifacts: res.artifacts, playlists: res.playlists, skipped: false };
}
