/**
 * The compiler: a validated rule tree (rules.ts) as one parameterized SQL condition on the song a
 * query reads. Field names and operators reach SQL only through the constant tables here, every
 * value a person typed is a bound parameter (`Prisma.sql` values, never `Prisma.raw`), and the
 * aliases of the compiled SQL are fixed: the song is `t`, its album `al`, its artist `ar`, and the
 * owner's listen totals `ls` (joined in only when the rules or the sort read them, by
 * evaluation.ts).
 *
 * Matching follows the same semantics the rest of Kima reads these columns with: the shown title
 * (the edited one, else the file's), the shown year (displayYear, else originalYear, else year;
 * utils/dateFilters.ts), the shown genres of utils/genreSql.ts (their names are compared in
 * TypeScript, since a SQL_ASCII database cannot fold them), the mood tags the song carries, the
 * album's row for albumId, the album's Artist.id for both artistId and albumArtistId (the one
 * artist the model stores per song), the album's first arrival as dateAdded, and the owner's
 * LikedTrack row for liked and likedAt. A text match ignores letter case in every script the way
 * services/textMatch.ts folds it.
 *
 * A date value is a day ("2026-01-31") or one ISO moment (rules.ts), and a day is its whole UTC day
 * wherever it bounds: "is" matches the day, "greater" starts after it, "less" ends before it, and
 * "between" covers both bound days whole. A moment is the instant itself.
 */

import { Prisma, SmartPlaylistSortDir, SmartPlaylistSortField } from "@prisma/client";
import { containsSql, foldedPattern } from "../textMatch";
import { effectiveYearSql } from "../../utils/dateFilters";
import { songGenreEmptySql, songGenreFilterSql } from "../../utils/genreSql";
import { assertSqlName } from "../../utils/playableSong";
import { FIELDS, isDayValue, isRule, type FieldName, type Rule, type RuleGroup, type RuleTree } from "./rules";

/** The aliases the compiled SQL reads, the same names the evaluation query gives the tables. */
export const SONG_ALIAS = "t";
export const ALBUM_ALIAS = "al";
export const ARTIST_ALIAS = "ar";
export const LISTEN_STATS_ALIAS = "ls";

const song = Prisma.raw(`"${SONG_ALIAS}"`);
const album = Prisma.raw(`"${ALBUM_ALIAS}"`);
const artist = Prisma.raw(`"${ARTIST_ALIAS}"`);
const listenStats = Prisma.raw(`"${LISTEN_STATS_ALIAS}"`);

/**
 * The column each field compares. `title` is the shown title (the edited one, else the file's),
 * `year` the shown year, `playCount` and `lastPlayedAt` the owner's listen totals from the fold
 * `evaluation.ts` joins as `ls`. `artistId` and `albumArtistId` are the same stored relation: the
 * album's Artist.id, the one artist the model stores per song. `genre`, `mood`, `liked` and
 * `likedAt` are not columns here; their tests build their own (likedAt reads the owner's like
 * moment through likedAtColumn).
 */
const FIELD_SQL: Record<FieldName, Prisma.Sql> = {
    title: Prisma.sql`COALESCE(NULLIF(${song}."displayTitle", ''), ${song}.title)`,
    artistId: Prisma.sql`${album}."artistId"`,
    albumArtistId: Prisma.sql`${album}."artistId"`,
    albumId: Prisma.sql`${album}.id`,
    genre: Prisma.empty,
    mood: Prisma.empty,
    year: effectiveYearSql(ALBUM_ALIAS),
    duration: Prisma.sql`${song}.duration`,
    bpm: Prisma.sql`${song}.bpm`,
    playCount: Prisma.sql`COALESCE(${listenStats}.plays, 0)`,
    dateAdded: Prisma.sql`${album}."createdAt"`,
    lastPlayedAt: Prisma.sql`${listenStats}.last`,
    likedAt: Prisma.empty,
    liked: Prisma.empty,
};

/** The column a rule compares: the field's own, or the owner's like moment for likedAt. */
function columnOf(field: FieldName, ctx: CompileContext): Prisma.Sql {
    return field === "likedAt" ? likedAtColumn(ctx) : FIELD_SQL[field];
}

/** What a compile step knows beyond the tree itself. */
export interface CompileContext {
    /** The owner whose listens and likes every aggregate binds. */
    userId: string;
}

/** The moment the owner liked the song: their one LikedTrack row for it, or nothing when they never did. */
function likedAtColumn(ctx: CompileContext): Prisma.Sql {
    return Prisma.sql`(SELECT liked."likedAt" FROM "LikedTrack" liked WHERE liked."userId" = ${ctx.userId} AND liked."trackId" = ${song}.id)`;
}

/** A text match that ignores letter case in every script: the query's case forms spelled out. */
function textIs(column: Prisma.Sql, value: string): Prisma.Sql {
    return Prisma.sql`${column} ~ ${`^${foldedPattern(value)}$`}`;
}

function textStartsWith(column: Prisma.Sql, value: string): Prisma.Sql {
    return Prisma.sql`${column} ~ ${`^${foldedPattern(value)}`}`;
}

/** When the song carries this mood tag, whatever the tag's case. */
function moodIs(value: string): Prisma.Sql {
    return Prisma.sql`EXISTS (SELECT 1 FROM unnest(${song}."moodTags") AS mood_tag(name) WHERE lower(mood_tag.name) = lower(${value}))`;
}

/** When the owner has the song liked. */
function likedExists(ctx: CompileContext): Prisma.Sql {
    return Prisma.sql`EXISTS (SELECT 1 FROM "LikedTrack" liked WHERE liked."userId" = ${ctx.userId} AND liked."trackId" = ${song}.id)`;
}

/** One day in milliseconds: a day bound covers its whole UTC day, which is what this steps past. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** A date value as one moment: a day is its first moment, an ISO moment itself. */
function dateMoment(value: string): Date {
    return new Date(isDayValue(value) ? `${value}T00:00:00.000Z` : value);
}

/** The moment after a day's whole span: where "greater than that day" and a day's upper bound stop. */
function dayAfter(value: string): Date {
    return new Date(dateMoment(value).getTime() + DAY_MS);
}

/** "is" over a date: the whole day when the value is a day, one instant when it is a moment. */
function dateIs(column: Prisma.Sql, value: string): Prisma.Sql {
    if (!isDayValue(value)) return Prisma.sql`${column} IS NOT DISTINCT FROM ${dateMoment(value)}`;
    return Prisma.sql`(${column} >= ${dateMoment(value)} AND ${column} < ${dayAfter(value)})`;
}

/** "greater" over a date: strictly after a day's span or a moment. */
function dateGreater(column: Prisma.Sql, value: string): Prisma.Sql {
    return isDayValue(value)
        ? Prisma.sql`${column} >= ${dayAfter(value)}`
        : Prisma.sql`${column} > ${dateMoment(value)}`;
}

/** "less" over a date: strictly before a day's span or a moment. */
function dateLess(column: Prisma.Sql, value: string): Prisma.Sql {
    return Prisma.sql`${column} < ${dateMoment(value)}`;
}

/** "between" over a date: from the lower bound's moment through the upper bound's whole day or instant. */
function dateBetween(column: Prisma.Sql, from: string, to: string): Prisma.Sql {
    return isDayValue(to)
        ? Prisma.sql`(${column} >= ${dateMoment(from)} AND ${column} < ${dayAfter(to)})`
        : Prisma.sql`(${column} >= ${dateMoment(from)} AND ${column} <= ${dateMoment(to)})`;
}

/** The emptiness test of a field: whether the song has nothing on record for it (rules.ts). */
async function emptinessTest(field: FieldName, ctx: CompileContext): Promise<Prisma.Sql> {
    switch (field) {
        case "title":
            return Prisma.sql`COALESCE(NULLIF(${song}."displayTitle", ''), ${song}.title) = ''`;
        case "genre":
            return songGenreEmptySql(SONG_ALIAS, ALBUM_ALIAS);
        case "mood":
            return Prisma.sql`COALESCE(cardinality(${song}."moodTags"), 0) = 0`;
        case "year":
            return Prisma.sql`${FIELD_SQL.year} IS NULL`;
        case "duration":
            return Prisma.sql`${song}.duration <= 0`;
        case "bpm":
            return Prisma.sql`${song}.bpm IS NULL`;
        case "playCount":
            return Prisma.sql`COALESCE(${listenStats}.plays, 0) = 0`;
        case "dateAdded":
            return Prisma.sql`${album}."createdAt" IS NULL`;
        case "lastPlayedAt":
            return Prisma.sql`${listenStats}.last IS NULL`;
        case "likedAt":
            return Prisma.sql`NOT EXISTS (SELECT 1 FROM "LikedTrack" liked WHERE liked."userId" = ${ctx.userId} AND liked."trackId" = ${song}.id)`;
        default:
            throw new Error(`emptinessTest: ${field} cannot hold nothing`);
    }
}

/** The one rule as a condition. `genre` asks the database for candidate songs first (shown-genre semantics). */
async function compileRule(rule: Rule, ctx: CompileContext): Promise<Prisma.Sql> {
    const value = rule.value;
    // The negation is null-inclusive: a song with nothing on record for the field does not hold "is", so it holds
    // "is not". A comparison over NULL is unknown, and NOT unknown is still unknown, so the negation is taken over
    // the test held true or false.
    const negate = (test: Prisma.Sql) =>
        rule.op === "isNot" || rule.op === "notContains" ? Prisma.sql`((${test}) IS NOT TRUE)` : test;

    if (rule.op === "isEmpty" || rule.op === "isNotEmpty") {
        const test = await emptinessTest(rule.field, ctx);
        return rule.op === "isEmpty" ? test : Prisma.sql`NOT (${test})`;
    }

    if (rule.field === "genre") {
        const match = rule.op === "contains" || rule.op === "notContains" ? "contains" : rule.op === "startsWith" ? "startsWith" : "exact";
        const test = await songGenreFilterSql(String(value), SONG_ALIAS, ALBUM_ALIAS, match);
        return negate(test);
    }

    if (rule.field === "liked") {
        const liked = likedExists(ctx);
        return (value === true) !== (rule.op === "isNot") ? liked : Prisma.sql`NOT (${liked})`;
    }

    if (rule.field === "mood") {
        return negate(moodIs(String(value)));
    }

    const column = columnOf(rule.field, ctx);
    if (FIELDS[rule.field] === "date") {
        switch (rule.op) {
            case "is":
                return dateIs(column, String(value));
            case "isNot":
                return negate(dateIs(column, String(value)));
            case "greater":
                return dateGreater(column, String(value));
            case "less":
                return dateLess(column, String(value));
            case "between": {
                const [from, to] = value as [string, string];
                return dateBetween(column, from, to);
            }
            default:
                throw new Error(`compileRule: unhandled operator ${rule.op}`);
        }
    }

    switch (rule.op) {
        case "is":
            return scalarIs(column, rule.field, value as string | number);
        case "isNot":
            return negate(scalarIs(column, rule.field, value as string | number));
        case "contains":
            return containsSql([column], String(value));
        case "notContains":
            return negate(containsSql([column], String(value)));
        case "startsWith":
            return textStartsWith(column, String(value));
        case "greater":
        case "less": {
            const bound = bindValue(rule.field, value as string | number);
            return rule.op === "greater"
                ? Prisma.sql`${column} > ${bound}`
                : Prisma.sql`${column} < ${bound}`;
        }
        case "between": {
            const [from, to] = value as [number, number];
            return Prisma.sql`(${column} >= ${bindValue(rule.field, from)} AND ${column} <= ${bindValue(rule.field, to)})`;
        }
        default:
            throw new Error(`compileRule: unhandled operator ${rule.op}`);
    }
}

/** A rule's value as the database compares it: a number field's value as a number, a text field's as sent. */
function bindValue(field: FieldName, value: string | number): number | string {
    return FIELDS[field] === "number" ? Number(value) : String(value);
}

/**
 * Equality of a text field (case-blind in every script) or a scalar field (null-safe for a field that can hold
 * nothing).
 */
function scalarIs(column: Prisma.Sql, field: FieldName, value: string | number): Prisma.Sql {
    if (FIELDS[field] === "text") return textIs(column, String(value));
    return Prisma.sql`${column} IS NOT DISTINCT FROM ${bindValue(field, value)}`;
}

async function compileNode(node: Rule | RuleGroup, ctx: CompileContext): Promise<Prisma.Sql> {
    if (isRule(node)) return compileRule(node, ctx);
    const parts: Prisma.Sql[] = [];
    for (const child of node.children) parts.push(await compileNode(child, ctx));
    return Prisma.sql`(${Prisma.join(parts, node.match === "all" ? " AND " : " OR ")})`;
}

/**
 * The validated tree as one condition on the song, to AND into the evaluation query's `WHERE`.
 * Every value in it is a bound parameter; only names this file chose are written into SQL text.
 */
export function compileRules(rules: RuleTree, ctx: CompileContext): Promise<Prisma.Sql> {
    for (const name of [SONG_ALIAS, ALBUM_ALIAS, ARTIST_ALIAS, LISTEN_STATS_ALIAS]) assertSqlName(name, "compileRules");
    return compileNode(rules.root, ctx);
}

/** The order the evaluation query sorts by, from the constant table above the one the sort fields take. */
export function orderBySql(sortField: SmartPlaylistSortField, sortDir: SmartPlaylistSortDir): Prisma.Sql {
    // Random ignores the direction: there is no column to order by.
    if (sortField === SmartPlaylistSortField.RANDOM) return Prisma.sql`random()`;
    const column = SORT_SQL[sortField];
    const dir = sortDir === SmartPlaylistSortDir.DESC ? Prisma.sql`DESC` : Prisma.sql`ASC`;
    // A song the owner never played sorts after one they did, in both directions; so does a song whose album
    // shows no year.
    const nulls =
        sortField === SmartPlaylistSortField.LAST_PLAYED || sortField === SmartPlaylistSortField.YEAR
            ? Prisma.sql` NULLS LAST`
            : Prisma.empty;
    return Prisma.sql`${column} ${dir}${nulls}`;
}

/** The album title a song shows (the edited one, else the file's): what "sort by album" orders by. */
const ALBUM_TITLE_SQL = Prisma.sql`COALESCE(NULLIF(${album}."displayTitle", ''), ${album}.title)`;

/** The column each sort field orders by. `title`, `album` and `year` sort by what the song shows. */
const SORT_SQL: Record<Exclude<SmartPlaylistSortField, "RANDOM">, Prisma.Sql> = {
    [SmartPlaylistSortField.TITLE]: FIELD_SQL.title,
    [SmartPlaylistSortField.ARTIST]: Prisma.sql`COALESCE(NULLIF(${artist}."displayName", ''), ${artist}.name)`,
    [SmartPlaylistSortField.ALBUM]: ALBUM_TITLE_SQL,
    [SmartPlaylistSortField.YEAR]: FIELD_SQL.year,
    [SmartPlaylistSortField.DATE_ADDED]: FIELD_SQL.dateAdded,
    [SmartPlaylistSortField.PLAY_COUNT]: FIELD_SQL.playCount,
    [SmartPlaylistSortField.LAST_PLAYED]: FIELD_SQL.lastPlayedAt,
    [SmartPlaylistSortField.DURATION]: FIELD_SQL.duration,
};
