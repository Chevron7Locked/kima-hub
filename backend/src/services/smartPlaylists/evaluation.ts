/**
 * Evaluating a smart playlist: the validated rule tree (rules.ts) as one SQL query over the
 * caller's library, run and cached.
 *
 * Filtering, sorting and the limit all happen in the database, in that order: the rules decide
 * which songs hold, the sort orders those, and the limit keeps the first `limit` of them. The
 * query offers only playable songs (utils/playableSong.ts, the one rule that excludes a missing or
 * corrupt file and anything off a library album), so a person's rules never have to and cannot
 * exclude them themselves.
 *
 * Play count and last played read the owner's listens through the canonical fold
 * (services/stats/listens.ts `listenRows`), the same one every count in Kima folds through, so a
 * kept play of a song that left the library counts for the copy that carries its history. The fold
 * is joined in as one grouped CTE only when the rules or the sort read it; there is no per-song
 * correlated count here. Every aggregate binds the authenticated owner's id: a query can only ever
 * see one person's listens and likes.
 *
 * The result is the ordered list of song ids, at most `limit` of them. That list is what the cache
 * (cache.ts) keeps, so a page of items is read from it without re-running the fold.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { assertSqlName, playableSongSql } from "../../utils/playableSong";
import { listenRows } from "../stats/listens";
import { libraryChangedAtCached } from "../libraryChanged";
import { cacheKey, readCachedIds, specHash, writeCachedIds, type CacheSegment } from "./cache";
import { rulesUseStats, STAT_SORT_FIELDS, type SmartPlaylistSpec } from "./rules";
import { ALBUM_ALIAS, ARTIST_ALIAS, LISTEN_STATS_ALIAS, SONG_ALIAS, compileRules, orderBySql } from "./rulesSql";
import { tasteVersion } from "./taste";

for (const name of [SONG_ALIAS, ALBUM_ALIAS, ARTIST_ALIAS, LISTEN_STATS_ALIAS]) assertSqlName(name, "evaluation");
const song = Prisma.raw(`"${SONG_ALIAS}"`);
const album = Prisma.raw(`"${ALBUM_ALIAS}"`);
const artist = Prisma.raw(`"${ARTIST_ALIAS}"`);
const listenStats = Prisma.raw(`"${LISTEN_STATS_ALIAS}"`);

/** The owner's listen totals per song, folded once inside the query that reads them. */
const LISTEN_STATS_CTE = Prisma.sql`
    listen_stats AS (
        SELECT p."trackId" AS tid, count(*)::int AS plays, max(p."playedAt") AS last
        FROM p
        WHERE p."trackId" IS NOT NULL
        GROUP BY p."trackId"
    )`;

const LISTEN_STATS_JOIN = Prisma.sql`LEFT JOIN listen_stats ${listenStats} ON ${listenStats}.tid = ${song}.id`;

/**
 * The songs that match the spec, in order: all of them, or the first `spec.limit` when the spec
 * names one. `userId` is the only person whose plays, likes and library the query can see: every
 * aggregate binds it.
 */
export async function evaluateSmartPlaylistIds(userId: string, spec: SmartPlaylistSpec): Promise<string[]> {
    const where = await compileRules(spec.rules, { userId });
    const needsStats = rulesUseStats(spec.rules) || STAT_SORT_FIELDS.includes(spec.sortField);

    const pick = Prisma.sql`
        SELECT ${song}.id
        FROM "Track" ${song}
        JOIN "Album" ${album} ON ${album}.id = ${song}."albumId"
        JOIN "Artist" ${artist} ON ${artist}.id = ${album}."artistId"
        ${needsStats ? LISTEN_STATS_JOIN : Prisma.empty}
        WHERE ${playableSongSql(SONG_ALIAS, ALBUM_ALIAS)} AND (${where})
        ORDER BY ${orderBySql(spec.sortField, spec.sortDir)}, ${song}.id ASC
        ${spec.limit === null ? Prisma.empty : Prisma.sql`LIMIT ${spec.limit}`}
    `;

    // With listens needed, the fold is the query's own prefix: one WITH chain, listen_stats beside
    // its last CTE. Without them the query is a plain select and folds nothing.
    const query = needsStats ? Prisma.sql`${listenRows(userId)}, ${LISTEN_STATS_CTE} ${pick}` : pick;

    const rows = await prisma.$queryRaw<Array<{ id: string }>>(query);
    return rows.map((row) => row.id);
}

/**
 * The evaluated ids of one smart playlist or preview, cached: the key names the owner, the
 * playlist, when the library last changed, the owner's taste version and the hash of the rules,
 * sort and limit, so any change to any of them computes again (cache.ts).
 */
export async function evaluateCachedIds(
    userId: string,
    segment: CacheSegment,
    spec: SmartPlaylistSpec,
): Promise<string[]> {
    const [libraryChangedAt, taste] = await Promise.all([libraryChangedAtCached(), tasteVersion(userId)]);
    const key = cacheKey(userId, segment, libraryChangedAt, taste, specHash(spec));
    const cached = await readCachedIds(key);
    if (cached !== null) return cached;
    const ids = await evaluateSmartPlaylistIds(userId, spec);
    await writeCachedIds(key, ids);
    return ids;
}
