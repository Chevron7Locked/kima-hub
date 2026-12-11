/**
 * Rule validation: the tree is accepted only in its own shape ({ version: 1, root: group } of
 * kinded rules and groups), with each field's own operators and value kinds, and refused everywhere
 * else. What is accepted is normalized (a day stays a day, a moment becomes one ISO moment) so the
 * same save compiles to the same SQL and hashes to the same cache key.
 */

import { SmartPlaylistSortDir, SmartPlaylistSortField } from "@prisma/client";
import {
    DEFAULT_LIMIT,
    DEFAULT_SORT_DIR,
    DEFAULT_SORT_FIELD,
    FIELDS,
    MAX_LIMIT,
    MIN_LIMIT,
    RULES_LIMITS,
    RULES_VERSION,
    RulesError,
    SORT_DIR_FROM_ENUM,
    SORT_DIR_TO_ENUM,
    SORT_FIELD_FROM_ENUM,
    SORT_FIELD_TO_ENUM,
    SORT_FIELD_VALUES,
    isRule,
    opsForField,
    rulesUseStats,
    validateRules,
    type FieldName,
    type OpName,
    type Rule,
} from "../rules";

const group = (children: unknown[], match: "all" | "any" = "all") => ({ kind: "group", match, children });
const rule = (field: string, op: string, value?: unknown) => ({ kind: "rule", field, op, ...(value === undefined ? {} : { value }) });
const root = (children: unknown[], match: "all" | "any" = "all") => ({ version: RULES_VERSION, root: group(children, match) });

/** The validator's answer for `input`, as the error's reason. */
function refused(input: unknown): string {
    try {
        validateRules(input);
    } catch (error) {
        if (error instanceof RulesError) return error.message;
        throw error;
    }
    throw new Error("expected the tree to be refused");
}

describe("the tree shape", () => {
    it("accepts one rule under a versioned root group and keeps it as sent", () => {
        const tree = validateRules(root([rule("title", "contains", "blue")]));
        expect(tree).toEqual({
            version: 1,
            root: { kind: "group", match: "all", children: [{ kind: "rule", field: "title", op: "contains", value: "blue" }] },
        });
    });

    it("accepts AND, OR and groups nested inside groups", () => {
        const tree = validateRules(
            root(
                [
                    rule("year", "greater", 2000),
                    { kind: "group", match: "any", children: [rule("mood", "is", "happy"), group([rule("liked", "is", true)])] },
                ],
                "any",
            ),
        );
        expect(tree.root.match).toBe("any");
        const inner = tree.root.children[1];
        expect(isRule(inner)).toBe(false);
        if (!isRule(inner)) {
            const deeper = inner.children[1];
            expect(isRule(deeper)).toBe(false);
            if (!isRule(deeper)) expect(deeper.children).toEqual([rule("liked", "is", true)]);
        }
    });

    it("knows a rule from a group", () => {
        expect(isRule({ kind: "rule", field: "title", op: "is", value: "x" } as Rule)).toBe(true);
        expect(isRule({ kind: "group", match: "all", children: [] })).toBe(false);
    });

    it("refuses a tree that is not version 1, or has no root group", () => {
        expect(refused({ root: group([rule("title", "is", "x")]) })).toContain("version");
        expect(refused({ version: 2, root: group([rule("title", "is", "x")]) })).toContain("version");
        expect(refused({ version: 1, root: rule("title", "is", "x") })).toContain("root");
        expect(refused([rule("title", "is", "x")])).toContain("must hold a root group");
        expect(refused("no")).toContain("must hold a root group");
    });

    it("refuses nodes that carry no kind, and a kind that is neither", () => {
        expect(refused({ version: 1, root: { match: "all", children: [rule("title", "is", "x")] } })).toContain("kind");
        expect(refused(root([{ field: "title", op: "is", value: "x" }]))).toContain("kind");
        expect(refused(root([{ kind: "note", field: "title", op: "is", value: "x" }]))).toContain("kind");
    });

    it("refuses keys that are not part of the tree, a group or a rule", () => {
        expect(refused({ ...root([rule("title", "is", "x")]), extra: 1 })).toContain('"extra"');
        expect(refused(root([{ ...group([rule("title", "is", "x")]), extra: 1 }]))).toContain('"extra"');
        expect(refused(root([{ ...rule("title", "is", "x"), trackId: "sneaked in" }]))).toContain('"trackId"');
    });

    it("refuses a group with no children, and caps depth, children and tree size", () => {
        expect(refused(root([]))).toContain("children");
        expect(refused(root([group([])]))).toContain("children");

        // One wrap per group level; the spread below makes the outermost the root, so this is one level over.
        let nested: unknown = rule("title", "is", "x");
        for (let i = 0; i < RULES_LIMITS.maxDepth + 1; i += 1) nested = group([nested]);
        expect(refused({ version: 1, root: nested })).toContain("nest");
        // The cap itself is within it.
        let within: unknown = rule("title", "is", "x");
        for (let i = 0; i < RULES_LIMITS.maxDepth; i += 1) within = group([within]);
        expect(validateRules({ version: 1, root: within })).toBeTruthy();

        const many = Array.from({ length: RULES_LIMITS.maxChildren + 1 }, () => rule("title", "is", "x"));
        expect(refused(root(many))).toContain("at most");

        const wide: unknown[] = [];
        for (let i = 0; i < RULES_LIMITS.maxChildren; i += 1) wide.push(group([rule("title", "is", "x")], "any"));
        expect(refused(root(wide))).toContain("rules and groups");
    });
});

describe("the operators of every field kind", () => {
    const cases: Array<[FieldName, OpName, unknown]> = [
        ["title", "is", "Blue"],
        ["title", "isNot", "Blue"],
        ["title", "contains", "lue"],
        ["title", "notContains", "lue"],
        ["title", "startsWith", "Blu"],
        ["albumId", "is", "album-cuid"],
        ["albumId", "isNot", "album-cuid"],
        ["genre", "is", "Rock"],
        ["genre", "isNot", "Punk Rock"],
        ["genre", "contains", "hip hop"],
        ["genre", "notContains", "hip hop"],
        ["genre", "startsWith", "punk"],
        ["artistId", "is", "artist-cuid"],
        ["artistId", "isNot", "artist-cuid"],
        ["albumArtistId", "is", "artist-cuid"],
        ["year", "is", 2001],
        ["year", "isNot", 2001],
        ["year", "greater", 2000],
        ["year", "less", 2010],
        ["year", "between", [1990, 2000]],
        ["duration", "greater", 180],
        ["bpm", "less", 120.5],
        ["playCount", "greater", 5],
        ["playCount", "between", [1, 10]],
    ];
    for (const [field, op, value] of cases) {
        it(`accepts ${field} ${op}`, () => {
            const tree = validateRules(root([rule(field, op, value)]));
            expect((tree.root.children[0] as Rule).op).toBe(op);
        });
    }

    it("accepts the date operators with a date value: a day stays a day, a moment becomes one ISO moment", () => {
        for (const op of ["is", "isNot", "greater", "less"] as const) {
            const tree = validateRules(root([rule("lastPlayedAt", op, "2026-01-31")]));
            expect((tree.root.children[0] as Rule).value).toBe("2026-01-31");
        }
        const added = validateRules(root([rule("dateAdded", "between", ["2026-01-01", "2026-03-01T12:00:00Z"])]));
        expect((added.root.children[0] as Rule).value).toEqual(["2026-01-01", "2026-03-01T12:00:00.000Z"]);
    });

    it("accepts the emptiness operators, without a value, on the kinds that can hold nothing", () => {
        for (const field of ["title", "genre", "mood", "year", "duration", "bpm", "playCount", "dateAdded", "lastPlayedAt", "likedAt"] as const) {
            for (const op of ["isEmpty", "isNotEmpty"] as const) {
                const tree = validateRules(root([rule(field, op)]));
                expect(tree.root.children[0]).toEqual({ kind: "rule", field, op, value: null });
            }
        }
    });

    it("takes a mood value only from the live moods", () => {
        expect(validateRules(root([rule("mood", "is", "happy")])).root.children[0]).toEqual({ kind: "rule", field: "mood", op: "is", value: "happy" });
        expect(refused(root([rule("mood", "is", "night")]))).toContain("moods");
        expect(refused(root([rule("mood", "is", "Happy")]))).toContain("moods");
    });

    it("takes a boolean only as true or false", () => {
        expect(validateRules(root([rule("liked", "isNot", false)])).root.children[0]).toEqual({ kind: "rule", field: "liked", op: "isNot", value: false });
        expect(refused(root([rule("liked", "is", "true")]))).toContain("true or false");
        expect(refused(root([rule("liked", "is")]))).toContain("needs a value");
    });

    it("refuses every operator a field kind does not take", () => {
        expect(refused(root([rule("year", "contains", "2000")]))).toContain('"contains" is not an operator of year');
        expect(refused(root([rule("title", "greater", "2000")]))).toContain('"greater" is not an operator of title');
        expect(refused(root([rule("artistId", "startsWith", "x")]))).toContain("startsWith");
        expect(refused(root([rule("dateAdded", "contains", "2026")]))).toContain("not an operator of dateAdded");
        expect(refused(root([rule("liked", "between", [true, false])]))).toContain("not an operator of liked");
        expect(refused(root([rule("liked", "isEmpty")]))).toContain("not an operator of liked");
        expect(refused(root([rule("albumId", "isEmpty")]))).toContain("not an operator of albumId");
    });

    it("refuses unknown fields and operators", () => {
        expect(refused(root([rule("trackId", "is", "x")]))).toContain("unknown field");
        expect(refused(root([rule("__proto__", "is", "x")]))).toContain("unknown field");
        expect(refused(root([rule("title", "regex", ".*")]))).toContain("unknown operator");
        expect(refused(root([rule("title", "gt", "x")]))).toContain("unknown operator");
    });
});

describe("rule values", () => {
    it("refuses the wrong kind of value for a field", () => {
        expect(refused(root([rule("year", "greater", "2000")]))).toContain("must be a number");
        expect(refused(root([rule("duration", "greater", 3.5)]))).toContain("whole number");
        expect(refused(root([rule("playCount", "less", -1.5)]))).toContain("whole number");
        expect(refused(root([rule("title", "contains", 5)]))).toContain("must be a non-empty text");
        expect(refused(root([rule("title", "is", "   ")]))).toContain("must be a non-empty text");
        expect(refused(root([rule("genre", "is", "")]))).toContain("genre");
        expect(refused(root([rule("artistId", "is", "")]))).toContain("artist id");
        expect(refused(root([rule("albumId", "is", "")]))).toContain("album id");
        expect(refused(root([rule("lastPlayedAt", "greater", "yesterday")]))).toContain("must be a date");
        expect(refused(root([rule("dateAdded", "less", 1770000000000)]))).toContain("must be a date");
        expect(refused(root([rule("dateAdded", "is", "2026-02-31")]))).toContain("must be a date");
    });

    it("refuses a between that is not two bounds of one field kind, lower first", () => {
        expect(refused(root([rule("year", "between", [2000])]))).toContain("two values");
        expect(refused(root([rule("year", "between", [2000, 1990])]))).toContain("lower bound");
        expect(refused(root([rule("year", "between", [2000, "2010"])]))).toContain("must be a number");
        expect(refused(root([rule("lastPlayedAt", "between", ["2026-01-01", "yesterday"])]))).toContain("must be a date");
        // A day's order is its span's order, whatever the values' shapes.
        expect(refused(root([rule("lastPlayedAt", "between", ["2026-02-01", "2026-01-31"])]))).toContain("lower bound");
        expect(validateRules(root([rule("lastPlayedAt", "between", ["2026-01-31", "2026-01-31"])]))).toBeTruthy();
        // An upper bound that is a whole day covers that day whole, so a lower bound inside the day is within it.
        expect(validateRules(root([rule("lastPlayedAt", "between", ["2026-01-31T12:00:00Z", "2026-01-31"])]))).toBeTruthy();
        // The day ends at its last millisecond, so a lower bound the next moment after is outside it.
        expect(refused(root([rule("lastPlayedAt", "between", ["2026-02-01T00:00:00Z", "2026-01-31"])]))).toContain("lower bound");
        expect(refused(root([rule("year", "between", "2000")]))).toContain("two values");
    });

    it("refuses a value the emptiness operators do not take, and one missing where one is needed", () => {
        expect(refused(root([rule("bpm", "isEmpty", 120)]))).toContain("takes no value");
        expect(refused(root([rule("mood", "isNotEmpty", "happy")]))).toContain("takes no value");
        expect(refused(root([rule("title", "contains")]))).toContain("needs a value");
    });

    it("caps a text value's length", () => {
        expect(refused(root([rule("title", "is", "x".repeat(501))]))).toContain("too long");
        expect(validateRules(root([rule("title", "is", "x".repeat(500))]))).toBeTruthy();
    });

    it("keeps numbers whole for the whole-number fields and any finite number for bpm", () => {
        expect(refused(root([rule("year", "between", [1990.5, 2000])]))).toContain("whole number");
        expect(refused(root([rule("year", "greater", 1990.5)]))).toContain("whole number");
        expect(validateRules(root([rule("bpm", "between", [120.5, 130])])).root.children[0]).toEqual({
            kind: "rule",
            field: "bpm",
            op: "between",
            value: [120.5, 130],
        });
        expect(validateRules(root([rule("bpm", "greater", 120.5)])).root.children[0]).toEqual({ kind: "rule", field: "bpm", op: "greater", value: 120.5 });
    });
});

describe("what a tree decides", () => {
    it("reads listens only for the rules and sorts that use them", () => {
        expect(rulesUseStats(validateRules(root([rule("playCount", "greater", 5)])))).toBe(true);
        expect(rulesUseStats(validateRules(root([rule("lastPlayedAt", "isEmpty")])))).toBe(true);
        expect(
            rulesUseStats(
                validateRules(root([rule("title", "is", "x"), group([rule("mood", "is", "calm")], "any")])),
            ),
        ).toBe(false);
    });

    it("names every field's kind and the operators it takes", () => {
        expect(FIELDS.genre).toBe("genre");
        expect(FIELDS.albumId).toBe("album");
        expect(opsForField("title")).toContain("startsWith");
        expect(opsForField("title")).toContain("isEmpty");
        expect(opsForField("bpm")).toContain("isEmpty");
        expect(opsForField("dateAdded")).toContain("isEmpty");
        expect(opsForField("artistId")).not.toContain("isEmpty");
        expect(opsForField("liked")).not.toContain("isEmpty");
    });

    it("round-trips the sort fields and directions between the API and the stored enum", () => {
        for (const value of SORT_FIELD_VALUES) {
            expect(SORT_FIELD_FROM_ENUM[SORT_FIELD_TO_ENUM[value]]).toBe(value);
        }
        expect(SORT_FIELD_TO_ENUM.dateAdded).toBe(SmartPlaylistSortField.DATE_ADDED);
        expect(SORT_FIELD_TO_ENUM.lastPlayedAt).toBe(SmartPlaylistSortField.LAST_PLAYED);
        expect(SORT_FIELD_TO_ENUM.playCount).toBe(SmartPlaylistSortField.PLAY_COUNT);
        expect(SORT_DIR_TO_ENUM.asc).toBe(SmartPlaylistSortDir.ASC);
        expect(SORT_DIR_FROM_ENUM[SmartPlaylistSortDir.DESC]).toBe("desc");
    });

    it("holds the limit between 1 and 500, and says what absent means", () => {
        expect(MIN_LIMIT).toBe(1);
        expect(MAX_LIMIT).toBe(500);
        expect(DEFAULT_LIMIT).toBe(500);
        expect(DEFAULT_SORT_FIELD).toBe("title");
        expect(DEFAULT_SORT_DIR).toBe("asc");
    });
});
