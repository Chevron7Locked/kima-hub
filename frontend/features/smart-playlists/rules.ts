/**
 * Building and checking a smart playlist's rule tree: the shapes the form edits, what counts as a filled-in rule,
 * and how the tree crosses the API boundary ({ version: 1, root }).
 */
import {
    OP_LABELS,
    fieldDef,
    opNeedsValue,
    opTakesRange,
    opsForField,
    type RuleCondition,
    type RuleField,
    type RuleGroup,
    type RuleNode,
    type RuleOp,
    type RuleTree,
    type RuleValue,
    type SmartPlaylist,
} from "./types";

/** An empty group: the root a new smart playlist starts from and the shape a nested group adds. */
export function emptyGroup(match: "all" | "any" = "all", children: RuleNode[] = []): RuleGroup {
    return { kind: "group", match, children };
}

/** The value a rule takes when it is first added for this field and operator. */
export function defaultValueFor(field: string, op: RuleOp): RuleValue {
    if (!opNeedsValue(op)) return null;
    if (opTakesRange(op)) {
        return fieldDef(field).type === "date" ? ["", ""] : [0, 0];
    }
    switch (fieldDef(field).type) {
        case "number":
            return 0;
        case "boolean":
            return true;
        default:
            return "";
    }
}

/** A rule the form starts a new row with; its value is chosen with the field and operator. */
export function newCondition(field: RuleField = "title"): RuleCondition {
    return { kind: "rule", field, op: "contains", value: defaultValueFor(field, "contains") };
}

/**
 * The field and operator to show a row with after its field changed: the operator stays when the new field's type
 * allows it, otherwise the first one that type allows. The value follows the operator and field.
 */
export function conditionForField(previous: RuleCondition, field: string): RuleCondition {
    const ops = opsForField(field);
    const op = ops.includes(previous.op) ? previous.op : ops[0];
    return { kind: "rule", field: field as RuleField, op, value: defaultValueFor(field, op) };
}

/** The row after its operator changed; an operator that takes no value drops the old one. */
export function conditionForOp(previous: RuleCondition, op: RuleOp): RuleCondition {
    return {
        kind: "rule",
        field: previous.field,
        op,
        value: opNeedsValue(op) ? defaultValueFor(previous.field, op) : null,
    };
}

export function isGroup(node: RuleNode): node is RuleGroup {
    return node.kind === "group";
}

/**
 * Whether one rule is complete and one the server takes: its operator is one of its field's, it holds what that
 * operator reads, whole numbers sit in the whole-number fields, and a "between" runs forwards. An "is empty" family
 * rule is complete without a value; "between" needs both ends, lower first; text needs something typed.
 */
export function isConditionValid(rule: RuleCondition): boolean {
    if (!opsForField(rule.field).includes(rule.op)) return false;
    if (!opNeedsValue(rule.op)) return true;
    if (opTakesRange(rule.op)) {
        const range = rule.value;
        if (!Array.isArray(range) || range.length !== 2 || !isScalarFilled(range[0]) || !isScalarFilled(range[1])) {
            return false;
        }
        return (
            isValueAcceptable(rule.field, range[0]) &&
            isValueAcceptable(rule.field, range[1]) &&
            // Ordered by the span it covers: the lower bound starts no later than the last moment the upper bound
            // covers, so an upper bound that is a whole day still takes a lower bound inside that day.
            boundSpan(rule.field, range[0]).start <= boundSpan(rule.field, range[1]).end
        );
    }
    return (
        isScalarFilled(rule.value as string | number | boolean | null) &&
        isValueAcceptable(rule.field, rule.value as string | number)
    );
}

/** Whether the server takes this value for the field: a whole number where only whole numbers go. */
function isValueAcceptable(field: string, value: string | number | boolean | null): boolean {
    return !(INTEGRAL_NUMBER_FIELDS.includes(field) && typeof value === "number" && !Number.isInteger(value));
}

/** The number fields that hold whole numbers only, as the server reads them (its INTEGRAL_NUMBER_FIELDS). */
const INTEGRAL_NUMBER_FIELDS: readonly string[] = ["year", "duration", "playCount"];

/** Whether a date value is a whole day ("2026-01-31") rather than one ISO moment. */
function isDayValue(value: string): boolean {
    return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** One day in milliseconds: a day bounds its whole UTC day, as the server reads it. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The first and last moment a bound covers: a day's whole UTC day, a moment or a number itself. */
function boundSpan(field: string, value: string | number): { start: number; end: number } {
    const text = String(value);
    if (fieldDef(field).type !== "date") return { start: Number(text), end: Number(text) };
    const start = isDayValue(text) ? Date.parse(`${text}T00:00:00.000Z`) : Date.parse(text);
    return { start, end: isDayValue(text) ? start + DAY_MS - 1 : start };
}

function isScalarFilled(value: string | number | boolean | null): boolean {
    if (value === null || value === undefined) return false;
    if (typeof value === "string") return value.trim().length > 0;
    if (typeof value === "number") return Number.isFinite(value);
    return typeof value === "boolean";
}

/** The first incomplete rule at or under this node, or null when every rule is complete. */
export function findInvalidRule(node: RuleNode): RuleCondition | null {
    if (!isGroup(node)) return isConditionValid(node) ? null : node;
    for (const child of node.children) {
        const bad = findInvalidRule(child);
        if (bad) return bad;
    }
    return null;
}

/**
 * Whether the tree is ready to save or preview: at least one rule, every one complete, and a shape the server takes
 * (backend services/smartPlaylists/rules.ts): no empty group anywhere, and the caps held. What this rejects the
 * server refuses with a 400, so the form never fires one.
 */
export function isTreeValid(root: RuleGroup): boolean {
    return findInvalidRule(root) === null && withinServerShape(root, 1, { nodes: 1 });
}

/** The caps the server holds on one save (its RULES_LIMITS), mirrored so a save never fires a request it refuses. */
export const RULES_LIMITS = {
    /** Groups, counting the root. */
    maxDepth: 8,
    /** Rules and groups together, counting the root. */
    maxNodes: 200,
    /** Children of one group. */
    maxChildren: 100,
} as const;

/** Whether this node and everything under it stays within the server's shape caps. */
function withinServerShape(node: RuleNode, depth: number, count: { nodes: number }): boolean {
    if (!isGroup(node)) return true;
    if (node.children.length === 0 || node.children.length > RULES_LIMITS.maxChildren) return false;
    if (depth > RULES_LIMITS.maxDepth) return false;
    for (const child of node.children) {
        count.nodes += 1;
        if (count.nodes > RULES_LIMITS.maxNodes) return false;
        if (!withinServerShape(child, depth + 1, count)) return false;
    }
    return true;
}

/** How many rules a tree holds, wherever they sit in its groups. */
export function ruleCount(node: RuleNode): number {
    if (!isGroup(node)) return 1;
    return node.children.reduce((sum, child) => sum + ruleCount(child), 0);
}

/** The tree as the API takes it: the version wrapped around the root group. */
export function serializeRules(root: RuleGroup): RuleTree {
    return { version: 1, root };
}

/**
 * The tree out of a `rules` value from the server. The version 1 shape is { version: 1, root: <group> }; a bare group
 * is read the same way, so a peer that writes the group itself is not rejected. Null when the value holds no group.
 */
export function parseRules(value: unknown): RuleTree | null {
    if (!value || typeof value !== "object") return null;
    const wrapper = value as { version?: unknown; root?: unknown; kind?: unknown; children?: unknown };
    const group = wrapper.kind === "group" ? wrapper : wrapper.root;
    return asGroup(group) ? { version: 1, root: group as RuleGroup } : null;
}

function asGroup(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const group = value as RuleGroup;
    return (
        group.kind === "group" &&
        (group.match === "all" || group.match === "any") &&
        Array.isArray(group.children) &&
        group.children.every((child) => isGroup(child) || isCondition(child))
    );
}

function isCondition(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const rule = value as RuleCondition;
    return rule.kind === "rule" && typeof rule.field === "string" && typeof rule.op === "string";
}

/** A stored smart playlist with its rules read as a tree; a playlist whose rules cannot be read keeps an empty
 * group. */
export function withParsedRules(playlist: Omit<SmartPlaylist, "rules"> & { rules: unknown }): SmartPlaylist {
    const parsed = parseRules(playlist.rules);
    return { ...playlist, rules: parsed ?? { version: 1, root: emptyGroup() } };
}

/** The rules a new smart playlist opens with: one rule the user then shapes. */
export function starterTree(): RuleTree {
    return serializeRules(emptyGroup("all", [newCondition("title")]));
}

/**
 * The tree in words, one line per rule ("title contains love", "year less than 1990"), wherever it sits in its
 * groups; the form's group headings carry which are matched all of and which any of. `resolve` turns a reference
 * value into its display name, so an artist rule reads as the artist's name rather than its id.
 */
export function describeTree(
    node: RuleNode,
    resolve: (field: string, value: string) => string = (_field, value) => value,
): string[] {
    if (!isGroup(node)) return [describeCondition(node, resolve)];
    return node.children.flatMap((child) => describeTree(child, resolve));
}

function describeCondition(rule: RuleCondition, resolve: (field: string, value: string) => string): string {
    const def = fieldDef(rule.field);
    const op = OP_LABELS[rule.op];
    if (!opNeedsValue(rule.op)) return `${def.label} ${op}`;
    if (opTakesRange(rule.op) && Array.isArray(rule.value)) {
        return `${def.label} ${op} ${resolve(rule.field, String(rule.value[0]))} and ${resolve(rule.field, String(rule.value[1]))}`;
    }
    const value =
        typeof rule.value === "boolean" ? (rule.value ? "yes" : "no") : resolve(rule.field, String(rule.value ?? ""));
    return `${def.label} ${op} ${value}`;
}
