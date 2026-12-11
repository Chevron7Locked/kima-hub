/**
 * Smart playlists: the DTO /api/smart-playlists sends and takes, and the version 1 rule tree.
 *
 * The rule value is the tree wrapped with its format version: { version: 1, root: <group> }. A group has
 * kind "group", match "all" or "any", children; a rule has kind "rule", field, op, value.
 */
import type { PlaylistEntry } from "@/lib/playlist-track";

/** A song as the smart playlist pages send it: the track row a playlist entry carries. */
export type SmartTrack = PlaylistEntry["track"];

export type SmartPlaylistSortDir = "asc" | "desc";

export interface SmartPlaylist {
    id: string;
    name: string;
    description: string | null;
    rules: RuleTree;
    /** Null means title. */
    sortField: SmartPlaylistSortField | null;
    sortDir: SmartPlaylistSortDir;
    /** Null keeps every matching song; otherwise a whole number of at least 1, applied after filtering and sorting. */
    limit: number | null;
    createdAt: string;
    updatedAt: string;
}

/** What a create sends and an update may send any part of. */
export interface SmartPlaylistInput {
    name?: string;
    description?: string | null;
    rules?: RuleTree;
    sortField?: SmartPlaylistSortField | null;
    sortDir?: SmartPlaylistSortDir;
    limit?: number | null;
}

export interface RuleTree {
    version: 1;
    root: RuleGroup;
}

export interface RuleGroup {
    kind: "group";
    match: "all" | "any";
    children: RuleNode[];
}

export interface RuleCondition {
    kind: "rule";
    field: RuleField;
    op: RuleOp;
    /**
     * A "between" value is its two ends, lower first, an end a number or date input cleared holding ""; the emptiness
     * operators take no value.
     */
    value: RuleValue;
}

export type RuleNode = RuleGroup | RuleCondition;

export type RuleValue = string | number | boolean | null | [number | "", number | ""] | [string, string];

/** One page of a result, as the preview and items routes answer it: the track rows the frontend already renders. */
export interface SmartPlaylistPage {
    tracks: SmartTrack[];
    total: number;
    offset: number;
    limit: number;
}

export type RuleOp =
    | "is"
    | "isNot"
    | "contains"
    | "notContains"
    | "startsWith"
    | "greater"
    | "less"
    | "between"
    | "isEmpty"
    | "isNotEmpty";

/** What a rule's value is, which decides its input and its operators. */
export type FieldType = "text" | "number" | "date" | "boolean" | "artist" | "album" | "genre" | "mood";

export type RuleField =
    | "title"
    | "artistId"
    | "albumArtistId"
    | "albumId"
    | "genre"
    | "mood"
    | "year"
    | "duration"
    | "bpm"
    | "playCount"
    | "dateAdded"
    | "lastPlayedAt"
    | "likedAt"
    | "liked";

export interface RuleFieldDef {
    key: RuleField;
    /** Lowercase, as every word of the interface is. */
    label: string;
    type: FieldType;
}

/**
 * The rule fields the version 1 tree validates. `artistId` and `albumArtistId` hold canonical Artist.id values, and
 * both resolve to the album's artist, the one stored artist relation a song carries; `albumArtistId` names that same
 * record from the album side, not a separate one. `albumId` is the album identity the track DTO shows.
 */
export const RULE_FIELDS: readonly RuleFieldDef[] = [
    { key: "title", label: "title", type: "text" },
    { key: "artistId", label: "artist", type: "artist" },
    { key: "albumArtistId", label: "album artist", type: "artist" },
    { key: "albumId", label: "album", type: "album" },
    { key: "genre", label: "genre", type: "genre" },
    { key: "mood", label: "mood", type: "mood" },
    { key: "year", label: "year", type: "number" },
    { key: "duration", label: "duration (seconds)", type: "number" },
    { key: "bpm", label: "bpm", type: "number" },
    { key: "playCount", label: "play count", type: "number" },
    { key: "dateAdded", label: "date added", type: "date" },
    { key: "lastPlayedAt", label: "last played", type: "date" },
    { key: "likedAt", label: "liked at", type: "date" },
    { key: "liked", label: "liked", type: "boolean" },
];

const OPS_BY_TYPE: Record<FieldType, readonly RuleOp[]> = {
    text: ["is", "isNot", "contains", "notContains", "startsWith", "isEmpty", "isNotEmpty"],
    genre: ["is", "isNot", "contains", "notContains", "startsWith", "isEmpty", "isNotEmpty"],
    mood: ["is", "isNot", "isEmpty", "isNotEmpty"],
    artist: ["is", "isNot"],
    album: ["is", "isNot"],
    number: ["is", "isNot", "greater", "less", "between", "isEmpty", "isNotEmpty"],
    date: ["is", "isNot", "greater", "less", "between", "isEmpty", "isNotEmpty"],
    boolean: ["is", "isNot"],
};

/** Lowercase names of the operators, as the rule form shows them. */
export const OP_LABELS: Record<RuleOp, string> = {
    is: "is",
    isNot: "is not",
    contains: "contains",
    notContains: "does not contain",
    startsWith: "starts with",
    greater: "greater than",
    less: "less than",
    between: "between",
    isEmpty: "is empty",
    isNotEmpty: "is not empty",
};

/** The moods a song can carry (backend services/moods/heads.ts, the live moods). */
export const MOOD_VALUES: readonly string[] = [
    "happy",
    "fun_quirky",
    "uplifting",
    "sad",
    "nostalgic",
    "dark",
    "trippy",
    "calm",
    "dreamy",
    "energetic",
    "aggressive",
    "epic",
    "party",
    "groovy",
    "romantic",
    "sexy",
    "summer",
    "driving",
    "workout",
    "focus",
    "sleep",
];

export type SmartPlaylistSortField =
    | "random"
    | "title"
    | "artist"
    | "album"
    | "year"
    | "duration"
    | "playCount"
    | "dateAdded"
    | "lastPlayedAt";

/** The result's orderings, in the order the form lists them. */
export const SORT_FIELDS: readonly SmartPlaylistSortField[] = [
    "random",
    "title",
    "artist",
    "album",
    "year",
    "duration",
    "playCount",
    "dateAdded",
    "lastPlayedAt",
];

/** The smallest number of songs a limited result keeps. There is no product cap: a null limit keeps every match. */
export const MIN_LIMIT = 1;

/**
 * The largest number of songs a limited result keeps: the stored column's integer range, a storage bound and not a
 * product cap. A write past it cannot be stored, so the form refuses it.
 */
export const MAX_LIMIT = 2_147_483_647;

/** The field a key names. */
export function fieldDef(field: string): RuleFieldDef {
    return RULE_FIELDS.find((f) => f.key === field) ?? { key: field as RuleField, label: field, type: "text" };
}

function fieldType(field: string): FieldType {
    return fieldDef(field).type;
}

/** The operators the field's type allows; anything else is invalid for it. */
export function opsForField(field: string): readonly RuleOp[] {
    return OPS_BY_TYPE[fieldType(field)];
}

/** Whether the operator takes a value at all (the "is empty" family takes none). */
export function opNeedsValue(op: RuleOp): boolean {
    return op !== "isEmpty" && op !== "isNotEmpty";
}

export function opTakesRange(op: RuleOp): boolean {
    return op === "between";
}

/** Lowercase name of a sort field, as the form and the page show it. */
const SORT_LABELS: Record<SmartPlaylistSortField, string> = {
    random: "random",
    title: "title",
    artist: "artist",
    album: "album",
    year: "year",
    duration: "duration",
    playCount: "play count",
    dateAdded: "date added",
    lastPlayedAt: "last played",
};

export function sortFieldLabel(field: string): string {
    return SORT_LABELS[field as SmartPlaylistSortField] ?? field;
}
