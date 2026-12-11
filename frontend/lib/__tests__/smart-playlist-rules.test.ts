/**
 * The rule tree of a smart playlist: which operators a field type allows (so the form only offers valid ones), what
 * counts as a filled-in rule, the all/any group shape, and the version 1 wrapper as it crosses the API.
 */
import { describe, expect, it } from "vitest";
import {
    conditionForField,
    conditionForOp,
    describeTree,
    emptyGroup,
    findInvalidRule,
    isConditionValid,
    isTreeValid,
    newCondition,
    parseRules,
    ruleCount,
    serializeRules,
    starterTree,
} from "@/features/smart-playlists/rules";
import { OP_LABELS, opsForField, type RuleCondition, type RuleGroup, type RuleOp } from "@/features/smart-playlists/types";

const condition = (over: Partial<RuleCondition> = {}): RuleCondition => ({
    kind: "rule",
    field: "title",
    op: "contains",
    value: "love",
    ...over,
});

describe("operators per field type", () => {
    it("offers text operators for a text field and none of the numeric ones", () => {
        const ops = opsForField("title");
        expect(ops).toContain("contains");
        expect(ops).toContain("startsWith");
        expect(ops).not.toContain("greater");
        expect(ops).not.toContain("between");
    });

    it("offers the ordering operators for a numeric field", () => {
        expect(opsForField("year")).toEqual(
            expect.arrayContaining(["greater", "less", "between"]),
        );
    });

    it("offers only is and is not for an artist or album pick", () => {
        expect(opsForField("artistId")).toEqual(["is", "isNot"]);
        expect(opsForField("albumId")).toEqual(["is", "isNot"]);
    });

    it("has a name for every operator it uses", () => {
        for (const ops of ["title", "year", "liked", "genre"].map((f) => opsForField(f))) {
            for (const op of ops) expect(OP_LABELS[op]).toBeTruthy();
        }
    });

    it("moves a rule to a valid operator when its field no longer allows the old one", () => {
        const moved = conditionForField(condition({ op: "contains" }), "artistId");
        expect(moved).toMatchObject({ field: "artistId", op: "is" });

        const kept = conditionForField(condition({ op: "isNot" }), "title");
        expect(kept).toMatchObject({ field: "title", op: "isNot" });
    });

    it("drops the value of an operator that takes none", () => {
        const rule = conditionForOp(condition(), "isEmpty");
        expect(rule.value).toBeNull();
    });
});

describe("rule validity", () => {
    it("needs something typed for a text rule", () => {
        expect(isConditionValid(condition({ value: "" }))).toBe(false);
        expect(isConditionValid(condition({ value: "  " }))).toBe(false);
        expect(isConditionValid(condition({ value: "love" }))).toBe(true);
    });

    it("accepts zero as a number and rejects a number that is not there", () => {
        expect(isConditionValid(condition({ field: "year", op: "greater", value: 0 }))).toBe(true);
        expect(isConditionValid(condition({ field: "year", op: "greater", value: null }))).toBe(false);
        expect(isConditionValid(condition({ field: "year", op: "greater", value: Number.NaN }))).toBe(false);
    });

    it("needs both ends of a between, and none of an is empty rule", () => {
        expect(isConditionValid(condition({ field: "year", op: "between", value: [1990, 1999] }))).toBe(true);
        expect(isConditionValid(condition({ field: "dateAdded", op: "between", value: ["2020-01-01", ""] }))).toBe(false);
        expect(isConditionValid(condition({ field: "year", op: "isEmpty", value: null }))).toBe(true);
    });

    it("rejects a between that runs backwards, counting a date day by its whole span", () => {
        expect(isConditionValid(condition({ field: "year", op: "between", value: [2000, 1990] }))).toBe(false);
        expect(isConditionValid(condition({ field: "dateAdded", op: "between", value: ["2026-02-01", "2026-01-31"] }))).toBe(false);
        expect(isConditionValid(condition({ field: "dateAdded", op: "between", value: ["2026-01-31", "2026-01-31"] }))).toBe(true);
        // An upper bound that is a whole day covers that day whole, so a lower bound inside the day is within it.
        expect(isConditionValid(condition({ field: "dateAdded", op: "between", value: ["2026-01-31T12:00:00Z", "2026-01-31"] }))).toBe(true);
        expect(isConditionValid(condition({ field: "dateAdded", op: "between", value: ["2026-02-01T00:00:00Z", "2026-01-31"] }))).toBe(false);
    });

    it("rejects a fractional value where the server takes whole numbers only", () => {
        expect(isConditionValid(condition({ field: "year", op: "greater", value: 1994.5 }))).toBe(false);
        expect(isConditionValid(condition({ field: "playCount", op: "between", value: [1.5, 3] }))).toBe(false);
        expect(isConditionValid(condition({ field: "duration", op: "is", value: 250 }))).toBe(true);
        expect(isConditionValid(condition({ field: "bpm", op: "greater", value: 120.5 }))).toBe(true);
    });

    it("rejects an operator the field's type does not allow", () => {
        expect(isConditionValid(condition({ field: "artistId", op: "greater" as RuleOp, value: 3 }))).toBe(false);
    });

    it("finds the one incomplete rule anywhere in the groups", () => {
        const tree = emptyGroup("all", [
            condition(),
            emptyGroup("any", [condition({ field: "year", op: "less", value: null })]),
        ]);
        expect(findInvalidRule(tree)?.field).toBe("year");
        expect(isTreeValid(tree)).toBe(false);
    });

    it("needs at least one rule to be ready", () => {
        expect(isTreeValid(emptyGroup("all", []))).toBe(false);
        expect(isTreeValid(emptyGroup("all", [condition()]))).toBe(true);
    });
});

describe("group shape", () => {
    it("builds a group with a match and its children, and a rule with kind rule", () => {
        const group = emptyGroup("any", [newCondition("title")]);
        expect(group).toMatchObject({ kind: "group", match: "any" });
        expect(group.children[0]).toMatchObject({ kind: "rule", field: "title", op: "contains" });
    });

    it("starts a new playlist with one rule in an all group", () => {
        const tree = starterTree();
        expect(tree.version).toBe(1);
        expect(tree.root.match).toBe("all");
        expect(ruleCount(tree.root)).toBe(1);
    });

    it("counts rules through nested groups", () => {
        const tree = emptyGroup("all", [condition(), emptyGroup("any", [condition(), condition()])]);
        expect(ruleCount(tree)).toBe(3);
    });

    it("rejects an empty group anywhere in the tree", () => {
        expect(isTreeValid(emptyGroup("all", [condition()]))).toBe(true);
        expect(isTreeValid(emptyGroup("all", [condition(), emptyGroup("any", [])]))).toBe(false);
    });

    it("holds the server's caps on depth, nodes and children", () => {
        expect(isTreeValid(emptyGroup("all", Array.from({ length: 100 }, () => condition())))).toBe(true);
        expect(isTreeValid(emptyGroup("all", Array.from({ length: 101 }, () => condition())))).toBe(false);

        const nested = (groups: number): RuleGroup =>
            groups === 1 ? emptyGroup("all", [condition()]) : emptyGroup("all", [nested(groups - 1)]);
        expect(isTreeValid(nested(8))).toBe(true);
        expect(isTreeValid(nested(9))).toBe(false);

        // A group and a rule count as one node each: a root of 100 one-rule groups is 201 nodes.
        const many = (groups: number): RuleGroup =>
            emptyGroup("all", Array.from({ length: groups }, () => emptyGroup("all", [condition()])));
        expect(isTreeValid(many(99))).toBe(true);
        expect(isTreeValid(many(100))).toBe(false);
    });

    it("flattens the tree to one line per rule, with reference values resolved", () => {
        const tree = emptyGroup("all", [
            condition(),
            condition({ field: "artistId", op: "is", value: "a1" }),
            condition({ field: "liked", op: "is", value: true }),
        ]);
        const names: Record<string, string> = { a1: "Radiohead" };
        expect(describeTree(tree, (field, value) => (field === "artistId" ? names[value] ?? value : value))).toEqual([
            "title contains love",
            "artist is Radiohead",
            "liked is yes",
        ]);
    });
});

describe("the rules as the API takes them", () => {
    it("wraps the root group with version 1", () => {
        const root = emptyGroup("any", [condition()]);
        expect(serializeRules(root)).toEqual({ version: 1, root });
    });

    it("reads the wrapped shape and a bare group alike", () => {
        const root = emptyGroup("all", [condition()]);
        expect(parseRules({ version: 1, root })?.root).toEqual(root);
        expect(parseRules(root)?.root).toEqual(root);
    });

    it("reads nothing at all from a value that holds no group", () => {
        expect(parseRules(null)).toBeNull();
        expect(parseRules({ version: 1 })).toBeNull();
        expect(parseRules({ kind: "group", match: "all", children: [{ kind: "nonsense" }] })).toBeNull();
    });

    it("round-trips what the form edits", () => {
        const root = emptyGroup("any", [
            condition({ field: "playCount", op: "between", value: [5, 10] }),
            emptyGroup("all", [condition({ field: "liked", op: "is", value: false })]),
        ]);
        expect(parseRules(serializeRules(root))?.root).toEqual(root);
    });
});
