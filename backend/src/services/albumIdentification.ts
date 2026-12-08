/**
 * Which MusicBrainz album (release group) an untagged album is, decided once from all its songs'
 * AcoustID answers: AcoustID is MusicBrainz looked up by sound, and lists every album a recording
 * is on, so the album most of the songs agree on, under this album's title, is the album.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { redisClient } from "../utils/redis";
import { topVoted } from "../utils/votes";
import { acoustidService } from "./acoustidService";
import { readIdentityTagsOnce } from "./acoustidIdentification";
import { fingerprintsToAsk, type FingerprintQuestion } from "./fingerprintChoice";
import { albumIdentityKey, editionlessKey, isGenericAlbumTitle } from "./albumIdentity";
import { NameIndex } from "./discovery/discoverEvidence";
import { findAlbumArtwork } from "./artwork";
import { LIBRARY_LOCATION } from "./libraryFilters";
import { flushShownChanges, noteGenresChange, notePictureChange, noteYearChange } from "./shownChanges";
import { DuplicateMbidError, reassignAlbumRgMbid } from "./mbidReassign";
import { musicBrainzService, type AlbumCatalogue } from "./musicbrainz";
import { sourcePauseController } from "./sourcePauseController";
import * as stageRecords from "./stages/stageRecords";

/** One song of the album: AcoustID's pick for it, or null when AcoustID has none. */
export interface AlbumSongAnswer {
    pick: {
        /** The pick's title (and version) is the song's; a length-only pick does not vote. */
        titleAgrees: boolean;
        /** Every album AcoustID lists for the picked recording. */
        releaseGroups: { id: string; title: string }[];
    } | null;
}

export type AlbumVerdict =
    | { kind: "assign"; releaseGroupId: string; title: string; votes: number; songs: number }
    | {
          kind: "none";
          reason: "generic-title" | "no-agreeing-album" | "short-of-majority" | "tie";
          votes: number;
          songs: number;
          leaders: string[];
      };

// Each song whose AcoustID pick agrees on title votes once for every album it lists whose title (edition words aside,
// "Deluxe" or "Remastered"; "(Live)" is kept) is this album's. The winner needs more than half of the album's songs; a
// tie is broken only by an exact title match. A generic title ("Greatest Hits") is never decided: too many albums share
// it.
export function voteAlbumReleaseGroup(albumTitle: string, songs: AlbumSongAnswer[]): AlbumVerdict {
    const none = (reason: Extract<AlbumVerdict, { kind: "none" }>["reason"], votes = 0, leaders: string[] = []) =>
        ({ kind: "none", reason, votes, songs: songs.length, leaders }) as const;
    if (isGenericAlbumTitle(albumTitle)) return none("generic-title");

    const key = editionlessKey(albumTitle);
    const tally = new Map<string, { title: string; votes: number }>();
    for (const song of songs) {
        if (!song.pick?.titleAgrees) continue;
        const named = new Map<string, string>();
        for (const rg of song.pick.releaseGroups) {
            if (rg.title && editionlessKey(rg.title) === key) named.set(rg.id, rg.title);
        }
        for (const [id, title] of named) {
            const row = tally.get(id) ?? { title, votes: 0 };
            row.votes += 1;
            tally.set(id, row);
        }
    }
    if (tally.size === 0) return none("no-agreeing-album");

    const most = Math.max(...[...tally.values()].map((row) => row.votes));
    const top = [...tally.entries()].filter(([, row]) => row.votes === most);
    let leaders = top;
    if (top.length > 1) {
        // A tie goes to the one album whose title is exactly this one's, if there is one.
        const exact = albumIdentityKey(albumTitle);
        leaders = top.filter(([, row]) => albumIdentityKey(row.title) === exact);
        if (leaders.length !== 1) return none("tie", most, top.map(([id]) => id));
    }
    const [releaseGroupId, winner] = leaders[0];
    if (winner.votes * 2 <= songs.length) return none("short-of-majority", winner.votes, [releaseGroupId]);
    return { kind: "assign", releaseGroupId, title: winner.title, votes: winner.votes, songs: songs.length };
}

/** What one tracklist fetch says about the album itself. */
export type AlbumFacts = {
    albumGenres: { name: string; count: number }[];
    originalYear: number | null;
    label: string | null;
};

export function albumFactsOf(catalogue: AlbumCatalogue): AlbumFacts {
    return { albumGenres: catalogue.genres, originalYear: catalogue.originalYear, label: catalogue.label };
}

/**
 * The album columns `fillAlbumFromCatalogue` reads: what is stored, so it fills only blanks and notes what a client
 * would see change.
 */
export type AlbumToFill = {
    id: string;
    year: number | null;
    originalYear: number | null;
    displayYear: number | null;
    label: string | null;
    genres: Prisma.JsonValue;
    userGenres: Prisma.JsonValue;
};

/** Fill the album's original year, label and top five genres, each only where still blank, so scan tags and manual
 * edits are never overwritten. A year or genre change a client shows is noted for the library-changed marker
 * (services/shownChanges.ts; the caller flushes). Writes inside `db`'s transaction when given. */
export async function fillAlbumFromCatalogue(
    album: AlbumToFill,
    answer: AlbumFacts,
    db: Prisma.TransactionClient = prisma,
): Promise<void> {
    // Each field is its own write that holds only while the column is still blank, so a value set between the read and
    // here (a scan, a person's edit) is kept, and a change is noted only for a write that matched. In a caller's
    // transaction the note is made before its commit, so a rollback leaves a marker for a change that never landed.
    if (album.year == null && answer.originalYear != null) {
        const year = answer.originalYear;
        const { count } = await db.album.updateMany({ where: { id: album.id, year: null }, data: { year } });
        if (count > 0) noteYearChange(album.id, { was: album, now: { ...album, year } });
    }
    if (!album.label && answer.label) {
        await db.album.updateMany({ where: { id: album.id, OR: [{ label: null }, { label: "" }] }, data: { label: answer.label } });
    }
    const existing = album.genres as string[] | null;
    if ((existing == null || existing.length === 0) && answer.albumGenres.length > 0) {
        const genres = topVoted(answer.albumGenres, 5);
        const blank = [{ genres: { equals: Prisma.DbNull } }, { genres: { equals: Prisma.JsonNull } }, { genres: { equals: [] } }];
        const { count } = await db.album.updateMany({ where: { id: album.id, OR: blank }, data: { genres } });
        if (count > 0) noteGenresChange("album", album.id, { was: album, now: { ...album, genres } });
    }
}

/** Albums worked on per round (an album already decided does not count) and how long a round may take. Chosen
 * limits, not measured: they decide how long work waits, never which album an id names. */
const ALBUMS_PER_ROUND = 10;
const ROUND_BUDGET_MS = 20_000;
/** A verdict is remembered this long (an unmatched AcoustID reply's lifetime), unless the songs change. */
const VERDICT_TTL = 7 * 24 * 3600;
/** A MusicBrainz failure puts the album aside this long, so it is not asked again every round. */
const POSTPONE_TTL = 15 * 60;
/** An album still missing an AcoustID reply is put aside this long (the batch hold is a minute). */
const MISSING_REPLY_TTL = 2 * 60;
/** How many backlog albums one round looks through, and where the next round resumes. */
const BACKLOG_PAGE = ALBUMS_PER_ROUND * 5;
let backlogCursor = "";

/** The song signature a remembered verdict was made for; an unreadable memo is no memo. */
function memoSignature(memo: string): string | undefined {
    try {
        return (JSON.parse(memo) as { signature?: string }).signature;
    } catch {
        return undefined;
    }
}

interface CandidateAlbum {
    id: string;
    /** Hash of the present songs' ids and fingerprints: a remembered verdict holds while it is unchanged. */
    signature: string;
    title: string;
    rgMbid: string;
    artistId: string;
    artist: string;
    artistMbid: string | null;
    year: number | null;
    originalYear: number | null;
    displayYear: number | null;
    label: string | null;
    genres: Prisma.JsonValue;
    userGenres: Prisma.JsonValue;
    coverUrl: string | null;
}

/**
 * LIBRARY albums with a placeholder id that no Discover suggestion holds by id, with every present
 * song's fingerprint settled. Albums Discover holds by artist and title are skipped by the caller.
 */
function candidateAlbums(filter: Prisma.Sql, order: Prisma.Sql, limit: number): Promise<CandidateAlbum[]> {
    return prisma.$queryRaw<CandidateAlbum[]>`
        SELECT a.id, a.title, a."rgMbid", a."artistId", ar.name AS artist, ar.mbid AS "artistMbid", a.year, a."originalYear", a."displayYear", a.label, a.genres, a."userGenres", a."coverUrl",
               (SELECT encode(sha256(convert_to(string_agg(
                           t.id || ':' || COALESCE(encode(sha256(convert_to(t."acoustidFingerprint", 'UTF8')), 'hex'), '-')
                               || ':' || (extract(epoch from t."fileModified") * 1000)::bigint::text,
                           '|' ORDER BY t.id), 'UTF8')), 'hex')
                  FROM "Track" t WHERE t."albumId" = a.id AND t."missingSince" IS NULL) AS signature
          FROM "Album" a JOIN "Artist" ar ON ar.id = a."artistId"
         WHERE a.location = ${LIBRARY_LOCATION}::"AlbumLocation"
           AND a."rgMbid" LIKE 'temp-%'
           AND ${filter}
           AND NOT EXISTS (SELECT 1 FROM "DiscoveryAlbum" d
                            WHERE d.status IN ('ACTIVE', 'LIKED') AND d."rgMbid" = a."rgMbid")
           AND EXISTS (SELECT 1 FROM "Track" t WHERE t."albumId" = a.id AND t."missingSince" IS NULL)
           AND NOT EXISTS (
                SELECT 1 FROM "Track" t
                 WHERE t."albumId" = a.id AND t."missingSince" IS NULL
                   AND NOT EXISTS (SELECT 1 FROM "TrackStage" fp
                                    WHERE fp."trackId" = t.id AND fp.stage = 'fingerprint'
                                      AND (fp.status IN ('done', 'blocked') OR (fp.status = 'failed' AND fp.retryable = false))))
         ORDER BY ${order}
         LIMIT ${limit}`;
}

// Gives untagged LIBRARY albums their MusicBrainz album id from their songs' AcoustID answers: first the albums of
// songs about to go out, then the backlog. Holds its caller for about ROUND_BUDGET_MS plus the album in hand. One
// album's failure never stops the round; a paused MusicBrainz waits for the next. Returns the ids of the albums given
// one.
export async function identifyAlbumsBySound(windowAlbumIds: string[]): Promise<string[]> {
    try {
        return await identifyRound(windowAlbumIds);
    } finally {
        // The covers this round found reach Subsonic clients as one change of the library.
        await flushShownChanges();
    }
}

async function identifyRound(windowAlbumIds: string[]): Promise<string[]> {
    if (await sourcePauseController.isPaused("musicbrainz")) return [];
    const started = Date.now();
    const assigned: string[] = [];
    let worked = 0;
    const spent = () => worked >= ALBUMS_PER_ROUND || Date.now() - started > ROUND_BUDGET_MS;
    // Albums Discover manages by artist (sameArtist) and title are Discover's, not the library's to identify.
    const suggestions = await prisma.discoveryAlbum.findMany({
        where: { status: { in: ["ACTIVE", "LIKED"] } },
        select: { artistName: true, artistMbid: true, albumTitle: true },
    });
    const discoverNames = new NameIndex();
    for (const d of suggestions) discoverNames.add(d.artistName, d.artistMbid, d.albumTitle);
    const work = async (album: CandidateAlbum) => {
        if (discoverNames.has(album.artist, album.artistMbid, album.title)) return;
        try {
            const outcome = await identifyAlbum(album);
            if (outcome !== "already-decided") worked += 1;
            if (outcome === "assigned") assigned.push(album.id);
        } catch (err) {
            worked += 1;
            logger.warn(`[AlbumIdentity] ${album.artist} — "${album.title}" not decided: ${(err as Error).message}`);
        }
    };

    if (windowAlbumIds.length > 0) {
        const window = await candidateAlbums(
            Prisma.sql`a.id = ANY(${windowAlbumIds})`,
            Prisma.sql`array_position(${windowAlbumIds}::text[], a.id)`,
            windowAlbumIds.length,
        );
        for (const album of window) {
            if (spent()) return assigned;
            await work(album);
        }
    }

    const skip = windowAlbumIds.length > 0 ? windowAlbumIds : [""];
    const backlog = await candidateAlbums(
        Prisma.sql`a.id > ${backlogCursor} AND NOT (a.id = ANY(${skip}))`,
        Prisma.sql`a.id`,
        BACKLOG_PAGE,
    );
    if (backlog.length === 0) backlogCursor = "";
    for (const album of backlog) {
        if (spent()) break;
        await work(album);
        backlogCursor = album.id;
    }
    if (backlog.length < BACKLOG_PAGE && !spent()) backlogCursor = "";
    return assigned;
}

type AlbumOutcome = "assigned" | "decided-none" | "postponed" | "already-decided";

async function identifyAlbum(album: CandidateAlbum): Promise<AlbumOutcome> {
    // A verdict holds while the album has the same songs and fingerprints (the database hashed them
    // with the candidate query), so a remembered album costs one Redis read, not a load of its songs.
    const signature = album.signature;
    const memoKey = `acoustid:album-vote:${album.id}`;
    const memo = await redisClient.get(memoKey).catch(() => null);
    if (memo && memoSignature(memo) === signature) return "already-decided";

    const tracks = await prisma.track.findMany({
        where: { albumId: album.id, missingSince: null },
        select: { id: true, title: true, filePath: true, duration: true, acoustidFingerprint: true, fileModified: true },
        orderBy: { id: "asc" },
    });
    if (tracks.length === 0) return "already-decided";
    const remember = (outcome: string, ttl = VERDICT_TTL) =>
        redisClient
            .setex(memoKey, ttl, JSON.stringify({ signature, outcome, at: new Date().toISOString() }))
            .catch(() => undefined);

    // Too many albums share a generic title for any vote to settle it: nothing is asked.
    if (isGenericAlbumTitle(album.title)) {
        await remember("generic-title");
        return "decided-none";
    }

    // Every fingerprinted song needs a saved reply; missing ones are asked in batches, and an album still missing one
    // waits for a later round. Songs are asked with the fingerprints identification itself uses, so one reply serves
    // both. Files are read after the memo check, so a remembered album opens none.
    const songs: { title: string; duration: number; options: FingerprintQuestion[] }[] = [];
    for (const t of tracks) {
        const options = fingerprintsToAsk(await readIdentityTagsOnce(t), t.acoustidFingerprint, t.duration);
        songs.push({ title: t.title, duration: t.duration, options });
    }
    // Where each song stands: a reply to use, a question still to ask, or no pick (every reply empty).
    const standing = async () => {
        const out: ({ use: FingerprintQuestion; answer: NonNullable<Awaited<ReturnType<typeof acoustidService.savedAnswer>>> } | { ask: FingerprintQuestion } | null)[] = [];
        for (const song of songs) {
            let state: (typeof out)[number] = null;
            for (const option of song.options) {
                const answer = await acoustidService.savedAnswer(option.duration, option.fingerprint, song.title);
                if (answer === undefined) {
                    state = { ask: option };
                    break;
                }
                if (answer !== null) {
                    state = { use: option, answer };
                    break;
                }
            }
            out.push(state);
        }
        return out;
    };
    // Two passes at most: the second asks the stored fingerprint of songs whose tag fingerprint got nothing.
    let states = await standing();
    for (let pass = 0; pass < 2; pass++) {
        const missing = states.flatMap((st) => (st && "ask" in st ? [st.ask] : []));
        if (missing.length === 0) break;
        await acoustidService.lookupMany(missing.map((q) => ({ duration: q.duration, fingerprint: q.fingerprint })));
        states = await standing();
    }
    if (states.some((st) => st && "ask" in st)) {
        await remember("waiting-for-acoustid", MISSING_REPLY_TTL);
        return "postponed";
    }

    const answers: AlbumSongAnswer[] = states.map((st) => ({
        pick: st && "use" in st ? { titleAgrees: st.answer.titleAgrees, releaseGroups: st.answer.releaseGroups } : null,
    }));
    const verdict = voteAlbumReleaseGroup(album.title, answers);
    if (verdict.kind === "none") {
        await remember(verdict.reason);
        return "decided-none";
    }

    // Another album already holds the id, or one of this artist's albums carries exactly its
    // title and is the better owner: leave both.
    const holder = await prisma.album.findUnique({ where: { rgMbid: verdict.releaseGroupId }, select: { id: true } });
    const sibling = await prisma.album.findFirst({
        where: { artistId: album.artistId, id: { not: album.id }, identityKey: albumIdentityKey(verdict.title) },
        select: { id: true },
    });
    if (holder || sibling) {
        await remember(holder ? "collision" : "sibling");
        return "decided-none";
    }

    // MusicBrainz must know the album and give its tracklist: an id it does not know is never
    // written. AcoustID's copy can hold an id MusicBrainz has since merged away; MusicBrainz then
    // answers with the surviving album, whose id is the one stored.
    const catalogue = await musicBrainzService.getAlbumCatalogue(verdict.releaseGroupId);
    if (catalogue.kind === "absent") {
        await remember("no-tracklist");
        return "decided-none";
    }
    if (catalogue.kind !== "answered") {
        await remember("postponed", POSTPONE_TTL);
        return "postponed";
    }
    // A tracklist saved before it named its release group (kept 30 days) has no such field: the vote's id then.
    const releaseGroupId = catalogue.value.releaseGroupMbid ?? verdict.releaseGroupId;
    if (releaseGroupId !== verdict.releaseGroupId) {
        const survivorHolder = await prisma.album.findUnique({ where: { rgMbid: releaseGroupId }, select: { id: true } });
        if (survivorHolder) {
            await remember("collision");
            return "decided-none";
        }
    }

    try {
        const moved = await reassignAlbumRgMbid(album.id, releaseGroupId, {
            source: "acoustid",
            expectedOld: album.rgMbid,
        });
        if (!moved) return "postponed";
    } catch (err) {
        if (!(err instanceof DuplicateMbidError)) throw err;
        await remember("collision");
        return "decided-none";
    }

    await fillAlbumFromCatalogue(album, albumFactsOf(catalogue.value));
    if (!album.coverUrl) {
        try {
            const found = await findAlbumArtwork({ rgMbid: releaseGroupId, artistName: album.artist, albumTitle: album.title });
            if (found) {
                const stored = await prisma.album.updateMany({ where: { id: album.id, coverUrl: null }, data: { coverUrl: found.url } });
                if (stored.count > 0) {
                    const own = await prisma.album.findUnique({ where: { id: album.id }, select: { userCoverUrl: true } });
                    notePictureChange("album", album.id, { was: null, now: found.url, own: own?.userCoverUrl });
                }
            }
        } catch {
            // A cover is optional; the album keeps its id without one.
        }
    }
    // Songs that found no recording before can now be named from the album's tracklist.
    const unnamed = await prisma.track.findMany({ where: { albumId: album.id, recordingMbid: null }, select: { id: true } });
    await stageRecords.askAgain({
        stages: ["recording"],
        trackIds: unnamed.map((t) => t.id),
        statuses: ["done"],
        undecidedOnly: true,
        keepIdentifiedRecordings: true,
        evidence: { reason: "album identified" },
    });
    await remember("assigned");
    logger.info(
        `[AlbumIdentity] ${album.artist} — "${album.title}" is MusicBrainz album ${releaseGroupId} ` +
            `("${verdict.title}"): ${verdict.votes} of ${verdict.songs} songs agree`,
    );
    return "assigned";
}
