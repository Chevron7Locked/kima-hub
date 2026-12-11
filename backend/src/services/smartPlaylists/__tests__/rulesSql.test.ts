/**
 * The compiler, without a database: the tree becomes one condition whose operators and column
 * names came from the compiler's own tables, and whose every value is a bound parameter. A hostile
 * value must be in the bound values, never in the SQL text. A day's value is its whole UTC day at
 * every bound edge. (The genre operators read candidate songs from the database first, so they are
 * covered by the evaluation tests instead.)
 */

import { SmartPlaylistSortDir, SmartPlaylistSortField } from "@prisma/client";
import { validateRules, type RuleTree } from "../rules";
import { compileRules, orderBySql } from "../rulesSql";

const group = (children: unknown[], match: "all" | "any" = "all") => ({ kind: "group", match, children });
const rule = (field: string, op: string, value?: unknown) => ({ kind: "rule", field, op, ...(value === undefined ? {} : { value }) });
const tree = (children: unknown[], match: "all" | "any" = "all"): RuleTree => validateRules({ version: 1, root: group(children, match) });

/** The SQL text of a compiled fragment, as the database would see it before the values are bound. */
const text = (sql: { strings: readonly string[] }) => sql.strings.join("?");

/** Every bound value of a compiled fragment, JSON so one assertion can look through all of them. */
const values = (sql: { values: readonly unknown[] }) => JSON.stringify(sql.values);

/** The bound values that are moments, as ISO text. */
const moments = (sql: { values: readonly unknown[] }) =>
    sql.values.filter((v): v is Date => v instanceof Date).map((d) => d.toISOString());

const HOSTILE = "'; DROP TABLE \"Track\"; --";

describe("the compiled condition", () => {
    it("joins AND and OR groups in parentheses, and nests them", async () => {
        const all = await compileRules(tree([rule("title", "is", "a"), rule("year", "greater", 2000)]), { userId: "u" });
        expect(text(all)).toContain(" AND ");
        expect(text(all)).not.toContain(" OR ");

        const any = await compileRules(tree([rule("title", "is", "a"), rule("year", "greater", 2000)], "any"), { userId: "u" });
        expect(text(any)).toContain(" OR ");
        expect(text(any)).not.toContain(" AND ");

        const nested = await compileRules(
            tree([rule("duration", "less", 300), group([rule("title", "is", "a"), rule("bpm", "greater", 120)], "any")]),
            { userId: "u" },
        );
        const t = text(nested);
        expect(t).toContain(" AND ");
        expect(t).toContain(" OR ");
        // Every group is parenthesized, so OR cannot bind wider than its group.
        expect(t.startsWith("(")).toBe(true);
        expect(t.endsWith(")")).toBe(true);
    });

    it("binds every value a rule carries, and writes none of them into SQL text", async () => {
        const compiled = await compileRules(
            tree([
                rule("title", "is", HOSTILE),
                rule("title", "contains", HOSTILE),
                rule("title", "startsWith", HOSTILE),
                rule("artistId", "is", HOSTILE),
                rule("year", "between", [1990, 2010]),
            ]),
            { userId: HOSTILE },
        );
        expect(text(compiled)).not.toMatch(/DROP TABLE/i);
        expect(values(compiled)).toMatch(/DROP TABLE/i);
        // The owner's id is bound like every other value, even though only this query may read their plays and likes.
        expect(text(compiled)).not.toContain(HOSTILE);
    });

    it("binds a day as its whole span at every bound edge, and a moment as one instant", async () => {
        const between = await compileRules(tree([rule("dateAdded", "between", ["2026-01-01", "2026-02-01"])]), { userId: "u" });
        expect(moments(between)).toEqual(["2026-01-01T00:00:00.000Z", "2026-02-02T00:00:00.000Z"]);
        // The upper bound is a day, so the day itself is covered: strictly before the moment after it.
        expect(text(between)).toContain(">= ");
        expect(text(between)).toContain(" < ");
        expect(text(between)).not.toContain("2026-01-01");

        const is = await compileRules(tree([rule("dateAdded", "is", "2026-01-01")]), { userId: "u" });
        expect(moments(is)).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]);

        const greater = await compileRules(tree([rule("dateAdded", "greater", "2026-01-01")]), { userId: "u" });
        expect(moments(greater)).toEqual(["2026-01-02T00:00:00.000Z"]);

        const less = await compileRules(tree([rule("dateAdded", "less", "2026-01-01")]), { userId: "u" });
        expect(moments(less)).toEqual(["2026-01-01T00:00:00.000Z"]);

        const instant = await compileRules(tree([rule("dateAdded", "is", "2026-01-01T12:00:00Z")]), { userId: "u" });
        expect(moments(instant)).toEqual(["2026-01-01T12:00:00.000Z"]);
        expect(text(instant)).toContain("IS NOT DISTINCT FROM");
    });

    it("compares a text value case-blind in every script, an own equality and a plain contains", async () => {
        const is = text(await compileRules(tree([rule("title", "is", "Björk")]), { userId: "u" }));
        // Equality anchors the case-blind pattern of the value's every case form.
        expect(is).toContain(" ~ ");

        const contains = text(await compileRules(tree([rule("title", "contains", "blue")]), { userId: "u" }));
        expect(contains).toContain("strpos(");

        const starts = text(await compileRules(tree([rule("title", "startsWith", "blue")]), { userId: "u" }));
        expect(starts).toContain(" ~ ");
    });

    it("empties a field that can hold nothing, in both directions", async () => {
        const empty = text(await compileRules(tree([rule("bpm", "isEmpty")]), { userId: "u" }));
        expect(empty).toContain("IS NULL");
        const notEmpty = text(await compileRules(tree([rule("lastPlayedAt", "isNotEmpty")]), { userId: "u" }));
        expect(notEmpty).toContain("NOT (");
        // No listens at all is what an empty play count is.
        const noListens = text(await compileRules(tree([rule("playCount", "isEmpty")]), { userId: "u" }));
        expect(noListens).toContain('"ls"');
    });

    it("reads the owner's likes and nothing else's: one user id, bound", async () => {
        const compiled = await compileRules(tree([rule("liked", "is", true)]), { userId: "user-1" });
        expect(text(compiled)).toContain('"LikedTrack"');
        expect(values(compiled)).toContain('"user-1"');
        expect(text(compiled)).not.toContain("user-1");

        const unliked = text(await compileRules(tree([rule("liked", "is", false)]), { userId: "user-1" }));
        expect(unliked).toContain("NOT (");

        // likedAt reads the same owner's like moment, and asks when it was.
        const likedAt = await compileRules(tree([rule("likedAt", "greater", "2026-01-01")]), { userId: "user-1" });
        expect(text(likedAt)).toContain('"LikedTrack"');
        expect(values(likedAt)).toContain('"user-1"');
    });

    it("reads the listen totals through the ls alias the evaluation query joins in", async () => {
        for (const [field, op, value] of [
            ["playCount", "greater", 5],
            ["lastPlayedAt", "less", "2026-01-01"],
        ] as const) {
            const t = text(await compileRules(tree([rule(field, op, value)]), { userId: "u" }));
            expect(t).toContain('"ls"');
        }
    });
});

describe("the compiled order", () => {
    it("orders by random with no column", () => {
        const order = orderBySql(SmartPlaylistSortField.RANDOM, SmartPlaylistSortDir.ASC);
        expect(text(order)).toBe("random()");
    });

    it("takes the direction from the enum alone and the column from the sort table", () => {
        expect(text(orderBySql(SmartPlaylistSortField.TITLE, SmartPlaylistSortDir.ASC))).toContain("ASC");
        expect(text(orderBySql(SmartPlaylistSortField.TITLE, SmartPlaylistSortDir.DESC))).toContain("DESC");
        for (const field of [
            SmartPlaylistSortField.TITLE,
            SmartPlaylistSortField.ARTIST,
            SmartPlaylistSortField.ALBUM,
            SmartPlaylistSortField.YEAR,
            SmartPlaylistSortField.DATE_ADDED,
            SmartPlaylistSortField.PLAY_COUNT,
            SmartPlaylistSortField.DURATION,
        ]) {
            expect(text(orderBySql(field, SmartPlaylistSortDir.ASC)).length).toBeGreaterThan(0);
        }
        // Sort by album orders by the album title a song shows, never by the album id a rule matches on.
        expect(text(orderBySql(SmartPlaylistSortField.ALBUM, SmartPlaylistSortDir.ASC))).toContain("displayTitle");
    });

    it("puts a song the owner never played after one they did, in both directions", () => {
        expect(text(orderBySql(SmartPlaylistSortField.LAST_PLAYED, SmartPlaylistSortDir.ASC))).toContain("NULLS LAST");
        expect(text(orderBySql(SmartPlaylistSortField.LAST_PLAYED, SmartPlaylistSortDir.DESC))).toContain("NULLS LAST");
        expect(text(orderBySql(SmartPlaylistSortField.PLAY_COUNT, SmartPlaylistSortDir.ASC))).not.toContain("NULLS");
    });

    it("puts a song whose album shows no year after one that does, in both directions", () => {
        expect(text(orderBySql(SmartPlaylistSortField.YEAR, SmartPlaylistSortDir.ASC))).toContain("NULLS LAST");
        expect(text(orderBySql(SmartPlaylistSortField.YEAR, SmartPlaylistSortDir.DESC))).toContain("NULLS LAST");
    });
});
