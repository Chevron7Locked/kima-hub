/**
 * Smart playlist rules: the tree a person saves, and the one place its shape is decided. This file
 * validates it strictly, and rulesSql.ts compiles the validated tree to parameterized SQL. Field
 * names and operators reach SQL only through the constant tables of these two files, and every
 * value a person typed is a bound parameter.
 *
 * The tree, version 1, is a group of rules and nested groups, each node carrying its kind:
 *
 *     { version: 1, root: group }
 *     group = { kind: "group", match: "all" | "any", children: [ rule | group, ... ] }
 *     rule  = { kind: "rule", field, op, value }
 *
 * "all" holds when every child holds, "any" when one does. A rule names a field, an operator and
 * (except for the emptiness operators, which take `null`) a value:
 *
 * - title         the song's shown title (the edited title, else the file's), text
 * - artistId      the id of the Artist row of the song's album, never a plain name
 * - albumArtistId the same stored relation as artistId: a song's artist is its album's artist, and
 *                 the model stores no separate album artist, so this names the same Artist.id.
 *                 It is kept as a field because a person builds a rule with it; it invents no
 *                 column and answers exactly what artistId answers
 * - albumId       the id of the song's Album row
 * - genre         the genres the song shows (its own tags most voted first, else its album's);
 *                 "is" is exactly that genre in any spelling and no other, "contains" also takes
 *                 genres that contain it, "startsWith" takes genres beginning with it
 *                 (utils/genreSql.ts, the shown-genre semantics)
 * - mood          one mood tag of the song (services/moods/heads.ts, the live moods)
 * - year          the year the song's album shows (displayYear, else originalYear, else year)
 * - duration      the song's length in seconds
 * - bpm           the song's beats per minute; absent until analysis
 * - playCount     how many listens the owner has of the song (the stats/listens fold, kept plays of
 *                 a gone song folded onto the copy that carries them)
 * - dateAdded     when the song's album first arrived (Album.createdAt, which a rescan never moves)
 * - lastPlayedAt  when the owner last listened to the song; absent while they never have
 * - likedAt       when the owner liked the song; absent while they never have
 * - liked         whether the owner has the song liked
 *
 * The operators, by the kind of field:
 *
 * - text    (title):           is, isNot, contains, notContains, startsWith,
 *                              isEmpty, isNotEmpty
 * - genre:                      is, isNot, contains, notContains, startsWith,
 *                              isEmpty, isNotEmpty
 * - mood:                       is, isNot, isEmpty, isNotEmpty
 * - artist  (artistId,
 *            albumArtistId):    is, isNot
 * - album   (albumId):          is, isNot
 * - number  (year, duration,
 *            bpm, playCount):   is, isNot, greater, less, between,
 *                              isEmpty, isNotEmpty
 * - date    (dateAdded,
 *            lastPlayedAt,
 *            likedAt):          is, isNot, greater, less, between,
 *                              isEmpty, isNotEmpty
 * - boolean (liked):            is, isNot
 *
 * "greater" and "less" are strict. isEmpty and isNotEmpty ask whether the song has nothing on
 * record for the field: no shown title, no shown genre, no mood tag, no year, no duration on record
 * (a length of zero or less), no beats per minute, no listens at all, no arrival on record (which
 * the model never leaves out, so dateAdded is empty matches nothing), never played, never liked. An
 * id or a boolean holds a value by definition and takes no emptiness operator.
 *
 * Text and genre matching ignores letter case in every script (the fold services/textMatch.ts uses
 * elsewhere). A date value is a day ("2026-01-31", a day the way a date picker gives one) or one ISO
 * moment, and a day is that whole UTC day wherever it bounds: "is" matches the day, "greater" starts
 * after it, "less" ends before it, "between" covers both bound days whole. A moment is the instant
 * itself. Dates are UTC. "between" takes two values of the field's own kind, lower bound first.
 *
 * What is deliberately not here: no field the model does not store. The tree caps (below) keep one
 * save bounded.
 */

import { SmartPlaylistSortDir, SmartPlaylistSortField } from "@prisma/client";
import { LIVE_MOODS } from "../moods/heads";

/** The version of tree this file validates and rulesSql.ts compiles. */
export const RULES_VERSION = 1;

/** How much tree one save may hold, so one request cannot make the compiler or the database work unbounded. */
export const RULES_LIMITS = {
    /** Groups, counting the root. */
    maxDepth: 8,
    /** Rules and groups together, counting the root. */
    maxNodes: 200,
    /** Children of one group. */
    maxChildren: 100,
} as const;

/** Why a tree was refused. The route turns it into the log line behind a plain 400. */
export class RulesError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RulesError";
    }
}

export type RuleMatch = "all" | "any";

/** The kinds of value a field compares. */
export type FieldKind = "text" | "genre" | "mood" | "artist" | "album" | "number" | "date" | "boolean";

/** The fields a rule may name, and the kind each compares. The only field names validation accepts. */
export const FIELDS = {
    title: "text",
    artistId: "artist",
    albumArtistId: "artist",
    albumId: "album",
    genre: "genre",
    mood: "mood",
    year: "number",
    duration: "number",
    bpm: "number",
    playCount: "number",
    dateAdded: "date",
    lastPlayedAt: "date",
    likedAt: "date",
    liked: "boolean",
} as const satisfies Record<string, FieldKind>;

export type FieldName = keyof typeof FIELDS;

/** The kinds of field an emptiness operator is meaningful on: every kind but an id and a boolean. */
const EMPTINESS_KINDS: readonly FieldKind[] = ["text", "genre", "mood", "number", "date"];

/** The number fields that hold whole numbers only. */
const INTEGRAL_NUMBER_FIELDS: readonly FieldName[] = ["year", "duration", "playCount"];

/** Every operator any field takes. The only operator names validation accepts. */
export const OPS = [
    "is",
    "isNot",
    "contains",
    "notContains",
    "startsWith",
    "greater",
    "less",
    "between",
    "isEmpty",
    "isNotEmpty",
] as const;

export type OpName = (typeof OPS)[number];

/** The operators each kind of field takes, emptiness aside. */
const OPS_BY_KIND: Record<FieldKind, readonly OpName[]> = {
    text: ["is", "isNot", "contains", "notContains", "startsWith"],
    genre: ["is", "isNot", "contains", "notContains", "startsWith"],
    mood: ["is", "isNot"],
    artist: ["is", "isNot"],
    album: ["is", "isNot"],
    number: ["is", "isNot", "greater", "less", "between"],
    date: ["is", "isNot", "greater", "less", "between"],
    boolean: ["is", "isNot"],
};

/** The operators one field takes: its kind's, and the emptiness pair where the kind can hold nothing. */
export function opsForField(field: FieldName): readonly OpName[] {
    const ops = OPS_BY_KIND[FIELDS[field]];
    return EMPTINESS_KINDS.includes(FIELDS[field]) ? [...ops, "isEmpty", "isNotEmpty"] : ops;
}

/**
 * A rule's value as the validated tree keeps it: JSON-safe, dates as day strings or ISO moments, none for an
 * emptiness operator.
 */
export type RuleValue = string | number | boolean | [number, number] | [string, string];

export interface Rule {
    kind: "rule";
    field: FieldName;
    op: OpName;
    value: RuleValue | null;
}

export interface RuleGroup {
    kind: "group";
    match: RuleMatch;
    children: Array<Rule | RuleGroup>;
}

/** The validated tree: its version wrapped around one root group. */
export interface RuleTree {
    version: typeof RULES_VERSION;
    root: RuleGroup;
}

/** Whether `node` is a rule (a leaf) rather than a group. */
export function isRule(node: Rule | RuleGroup): node is Rule {
    return node.kind === "rule";
}

/** A whole smart playlist's evaluation spec: what to match, how to order it, and how many to keep. */
export interface SmartPlaylistSpec {
    rules: RuleTree;
    sortField: SmartPlaylistSortField;
    sortDir: SmartPlaylistSortDir;
    /** Null keeps every matching song; otherwise a whole number of at least 1, kept after filtering and sorting. */
    limit: number | null;
}

/** The smallest number of songs a limited result keeps. There is no largest: null keeps every match. */
export const MIN_LIMIT = 1;

/**
 * The largest number of songs a limited result keeps: the stored column's PostgreSQL INTEGER range, a storage bound
 * and not a product cap. A write past it cannot be stored, so it is refused at the door.
 */
export const MAX_LIMIT = 2_147_483_647;

/** The sort fields as the API names them; the stored enum is the same list in SCREAMING_CASE. */
export const SORT_FIELD_VALUES = [
    "random",
    "title",
    "artist",
    "album",
    "year",
    "duration",
    "playCount",
    "dateAdded",
    "lastPlayedAt",
] as const;

export type SortFieldValue = (typeof SORT_FIELD_VALUES)[number];

/** What a request's absent or null sort field means. */
export const DEFAULT_SORT_FIELD: SortFieldValue = "title";

export const SORT_FIELD_TO_ENUM: Record<SortFieldValue, SmartPlaylistSortField> = {
    random: SmartPlaylistSortField.RANDOM,
    title: SmartPlaylistSortField.TITLE,
    artist: SmartPlaylistSortField.ARTIST,
    album: SmartPlaylistSortField.ALBUM,
    year: SmartPlaylistSortField.YEAR,
    duration: SmartPlaylistSortField.DURATION,
    playCount: SmartPlaylistSortField.PLAY_COUNT,
    dateAdded: SmartPlaylistSortField.DATE_ADDED,
    lastPlayedAt: SmartPlaylistSortField.LAST_PLAYED,
};

export const SORT_FIELD_FROM_ENUM: Record<SmartPlaylistSortField, SortFieldValue> = {
    [SmartPlaylistSortField.RANDOM]: "random",
    [SmartPlaylistSortField.TITLE]: "title",
    [SmartPlaylistSortField.ARTIST]: "artist",
    [SmartPlaylistSortField.ALBUM]: "album",
    [SmartPlaylistSortField.YEAR]: "year",
    [SmartPlaylistSortField.DURATION]: "duration",
    [SmartPlaylistSortField.PLAY_COUNT]: "playCount",
    [SmartPlaylistSortField.DATE_ADDED]: "dateAdded",
    [SmartPlaylistSortField.LAST_PLAYED]: "lastPlayedAt",
};

/** The sort directions as the API names them. */
export const SORT_DIR_VALUES = ["asc", "desc"] as const;

export type SortDirValue = (typeof SORT_DIR_VALUES)[number];

/** What a request's absent or null sort direction means. */
export const DEFAULT_SORT_DIR: SortDirValue = "asc";

export const SORT_DIR_TO_ENUM: Record<SortDirValue, SmartPlaylistSortDir> = {
    asc: SmartPlaylistSortDir.ASC,
    desc: SmartPlaylistSortDir.DESC,
};

export const SORT_DIR_FROM_ENUM: Record<SmartPlaylistSortDir, SortDirValue> = {
    [SmartPlaylistSortDir.ASC]: "asc",
    [SmartPlaylistSortDir.DESC]: "desc",
};

/** The sort fields whose order reads the owner's listens (the fold the compiler joins in). */
export const STAT_SORT_FIELDS: readonly SmartPlaylistSortField[] = [
    SmartPlaylistSortField.PLAY_COUNT,
    SmartPlaylistSortField.LAST_PLAYED,
];

/** Whether the tree matches anything through the owner's listens. */
export function rulesUseStats(rules: RuleTree): boolean {
    const walk = (node: Rule | RuleGroup): boolean =>
        isRule(node)
            ? node.field === "playCount" || node.field === "lastPlayedAt"
            : node.children.some(walk);
    return walk(rules.root);
}

/**
 * A date as the validated tree keeps it: a day ("2026-01-31") stays the day, an ISO moment is
 * normalized to one, so the compiler can tell a day's span from a point in time. `isDayValue` says
 * which one a value is.
 */
function normalizeDate(value: unknown, where: string): string {
    if (typeof value !== "string" || value === "") throw new RulesError(`${where}: must be a date`);
    if (isDayValue(value)) {
        // Date.parse takes "2026-02-31" as a moment in March: a day only when it round-trips.
        const time = Date.parse(`${value}T00:00:00.000Z`);
        if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
            throw new RulesError(`${where}: must be a date`);
        }
        return value;
    }
    const time = Date.parse(value);
    if (!Number.isFinite(time)) throw new RulesError(`${where}: must be a date`);
    return new Date(time).toISOString();
}

/** Whether a date value is a whole day ("2026-01-31") rather than one ISO moment. */
export function isDayValue(value: string): boolean {
    return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** One day in milliseconds: a day bound covers its whole UTC day wherever it bounds (rulesSql.ts). */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The last moment a bound covers: a day's last millisecond, a moment itself. What a between's order compares. */
function boundThrough(value: string): number {
    return isDayValue(value) ? Date.parse(`${value}T00:00:00.000Z`) + DAY_MS - 1 : Date.parse(value);
}

function normalizeNumber(value: unknown, field: FieldName, where: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new RulesError(`${where}: must be a number`);
    if (INTEGRAL_NUMBER_FIELDS.includes(field) && !Number.isInteger(value)) {
        throw new RulesError(`${where}: must be a whole number`);
    }
    return value;
}

function normalizeScalar(value: unknown, field: FieldName, where: string): RuleValue {
    switch (FIELDS[field]) {
        case "text":
            if (typeof value !== "string" || value.trim() === "") throw new RulesError(`${where}: must be a non-empty text`);
            if (value.length > 500) throw new RulesError(`${where}: is too long`);
            return value;
        case "artist":
            if (typeof value !== "string" || value === "") throw new RulesError(`${where}: must be an artist id`);
            if (value.length > 100) throw new RulesError(`${where}: is too long`);
            return value;
        case "album":
            if (typeof value !== "string" || value === "") throw new RulesError(`${where}: must be an album id`);
            if (value.length > 100) throw new RulesError(`${where}: is too long`);
            return value;
        case "genre":
            if (typeof value !== "string" || value.trim() === "") throw new RulesError(`${where}: must be a genre name`);
            if (value.length > 200) throw new RulesError(`${where}: is too long`);
            return value;
        case "mood":
            // The tags a song can carry are the live moods (services/moods/heads.ts); nothing else tags one.
            if (typeof value !== "string" || !(LIVE_MOODS as readonly string[]).includes(value)) {
                throw new RulesError(`${where}: must be one of the moods`);
            }
            return value;
        case "number":
            return normalizeNumber(value, field, where);
        case "date":
            return normalizeDate(value, where);
        case "boolean":
            if (typeof value !== "boolean") throw new RulesError(`${where}: must be true or false`);
            return value;
    }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function validateRule(input: Record<string, unknown>, where: string): Rule {
    if (input.kind !== "rule") throw new RulesError(`${where}.kind: must be "rule"`);
    for (const key of Object.keys(input)) {
        if (key !== "kind" && key !== "field" && key !== "op" && key !== "value") {
            throw new RulesError(`${where}: "${key}" is not part of a rule`);
        }
    }
    const { field, op, value } = input;
    // Own keys only: `in` would take `__proto__` and its like for a field name.
    if (typeof field !== "string" || !Object.hasOwn(FIELDS, field)) {
        throw new RulesError(`${where}.field: unknown field`);
    }
    if (typeof op !== "string" || !(OPS as readonly string[]).includes(op)) {
        throw new RulesError(`${where}.op: unknown operator`);
    }
    const name = field as FieldName;
    const operator = op as OpName;
    if (!opsForField(name).includes(operator)) {
        throw new RulesError(`${where}.op: "${operator}" is not an operator of ${name}`);
    }
    if (operator === "isEmpty" || operator === "isNotEmpty") {
        if (value !== undefined && value !== null) throw new RulesError(`${where}.value: ${operator} takes no value`);
        return { kind: "rule", field: name, op: operator, value: null };
    }
    if (value === undefined || value === null) throw new RulesError(`${where}.value: ${operator} needs a value`);
    if (operator === "between") {
        if (!Array.isArray(value) || value.length !== 2) {
            throw new RulesError(`${where}.value: between takes two values`);
        }
        const [from, to] = value;
        const low = normalizeScalar(from, name, `${where}.value[0]`);
        const high = normalizeScalar(to, name, `${where}.value[1]`);
        // A between is ordered by the span it covers: the lower bound starts no later than the last moment the
        // upper bound covers, so an upper bound that is a whole day still takes a lower bound inside that day.
        const lowAt = FIELDS[name] === "date" ? Date.parse(String(low)) : Number(low);
        const highAt = FIELDS[name] === "date" ? boundThrough(String(high)) : Number(high);
        if (lowAt > highAt) {
            throw new RulesError(`${where}.value: the lower bound must not be above the upper one`);
        }
        return { kind: "rule", field: name, op: operator, value: [low, high] as [number, number] | [string, string] };
    }
    return { kind: "rule", field: name, op: operator, value: normalizeScalar(value, name, `${where}.value`) };
}

function validateGroup(input: Record<string, unknown>, where: string, depth: number, count: { nodes: number }): RuleGroup {
    if (input.kind !== "group") throw new RulesError(`${where}.kind: must be "group"`);
    for (const key of Object.keys(input)) {
        if (key !== "kind" && key !== "match" && key !== "children") {
            throw new RulesError(`${where}: "${key}" is not part of a group`);
        }
    }
    const { match, children } = input;
    if (match !== "all" && match !== "any") throw new RulesError(`${where}.match: must be "all" or "any"`);
    if (!Array.isArray(children) || children.length === 0) throw new RulesError(`${where}.children: must not be empty`);
    if (children.length > RULES_LIMITS.maxChildren) {
        throw new RulesError(`${where}.children: at most ${RULES_LIMITS.maxChildren} in one group`);
    }
    if (depth > RULES_LIMITS.maxDepth) {
        throw new RulesError(`${where}: groups nest at most ${RULES_LIMITS.maxDepth} deep`);
    }
    return {
        kind: "group",
        match,
        children: children.map((child, i) => {
            const childWhere = `${where}.children[${i}]`;
            if (!isPlainObject(child)) throw new RulesError(`${childWhere}: must be a rule or a group`);
            count.nodes += 1;
            if (count.nodes > RULES_LIMITS.maxNodes) {
                throw new RulesError(`${where}: a tree holds at most ${RULES_LIMITS.maxNodes} rules and groups`);
            }
            if (child.kind !== "group" && child.kind !== "rule") {
                throw new RulesError(`${childWhere}.kind: must be "rule" or "group"`);
            }
            return child.kind === "group" ? validateGroup(child, childWhere, depth + 1, count) : validateRule(child, childWhere);
        }),
    };
}

/**
 * The tree as it is stored and compiled: every key checked, every node tagged with its kind, every
 * field and operator one the field takes, every value of the field's kind and JSON-safe (dates as
 * ISO moments), the caps held. Throws `RulesError` naming the place it refused; nothing of the tree
 * itself is in the message.
 */
export function validateRules(input: unknown): RuleTree {
    if (!isPlainObject(input)) throw new RulesError("rules: must hold a root group");
    if (input.version !== RULES_VERSION) throw new RulesError(`rules.version: must be ${RULES_VERSION}`);
    for (const key of Object.keys(input)) {
        if (key !== "version" && key !== "root") {
            throw new RulesError(`rules: "${key}" is not part of a rules tree`);
        }
    }
    if (!isPlainObject(input.root)) throw new RulesError("rules.root: must be a group");
    const count = { nodes: 1 };
    return { version: RULES_VERSION, root: validateGroup(input.root, "rules.root", 1, count) };
}
