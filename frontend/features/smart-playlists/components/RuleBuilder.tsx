"use client";

import { Plus, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { OP_LABELS, RULE_FIELDS, opsForField } from "../types";
import {
    conditionForField,
    conditionForOp,
    emptyGroup,
    isGroup,
    newCondition,
} from "../rules";
import type { RuleCondition, RuleGroup, RuleNode, RuleOp } from "../types";
import { ValueInput } from "./ValueInput";

const CONTROL =
    "h-9 rounded-lg border border-white/10 bg-white/5 px-2 text-sm text-white outline-none focus:border-brand/50 focus:ring-1 focus:ring-brand/30";

const ADD_BUTTON =
    "flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-white/5 hover:text-white";

const REMOVE_BUTTON =
    "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-white/10 hover:text-danger-light";

interface RuleBuilderProps {
    group: RuleGroup;
    onChange: (group: RuleGroup) => void;
    /** A nested group can be deleted; the root group cannot. */
    onRemove?: () => void;
}

/**
 * The rule tree's editor: one row per condition (field, operator, value) inside groups that match all or any of
 * their children, and groups inside groups. No dialogs: conditions and groups are added and removed in place. Only
 * the operators the chosen field's type allows are offered.
 */
export function RuleBuilder({ group, onChange, onRemove }: RuleBuilderProps) {
    const setChild = (index: number, node: RuleNode) =>
        onChange({ ...group, children: group.children.map((child, i) => (i === index ? node : child)) });
    const removeChild = (index: number) =>
        onChange({ ...group, children: group.children.filter((_, i) => i !== index) });

    return (
        <div
            className={cn(
                "space-y-3",
                onRemove &&
                    "rounded-lg border border-white/10 bg-white/[0.02] p-3",
            )}
        >
            <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-[var(--text-muted)]">match</span>
                <span role="group" aria-label="match" className="flex overflow-hidden rounded-lg border border-white/10">
                    {(["all", "any"] as const).map((match) => (
                        <button
                            key={match}
                            type="button"
                            aria-pressed={group.match === match}
                            onClick={() => onChange({ ...group, match })}
                            className={cn(
                                "px-3 py-1.5 text-xs transition-colors",
                                group.match === match
                                    ? "bg-brand/15 text-brand"
                                    : "text-[var(--text-muted)] hover:bg-white/5 hover:text-white",
                            )}
                        >
                            {match}
                        </button>
                    ))}
                </span>
                <span className="text-xs text-[var(--text-muted)]">
                    of these conditions
                </span>
                {onRemove && (
                    <button
                        type="button"
                        aria-label="remove group"
                        title="remove group"
                        onClick={onRemove}
                        className={cn(REMOVE_BUTTON, "ml-auto")}
                    >
                        <X className="h-4 w-4" />
                    </button>
                )}
            </div>

            <ul className="space-y-2">
                {group.children.map((child, index) => (
                    <li key={index}>
                        {isGroup(child) ? (
                            <RuleBuilder
                                group={child}
                                onChange={(next) => setChild(index, next)}
                                onRemove={() => removeChild(index)}
                            />
                        ) : (
                            <ConditionRow
                                rule={child}
                                onChange={(next) => setChild(index, next)}
                                onRemove={() => removeChild(index)}
                            />
                        )}
                    </li>
                ))}
            </ul>

            <div className="flex flex-wrap items-center gap-1">
                <button
                    type="button"
                    aria-label="add condition"
                    onClick={() =>
                        onChange({ ...group, children: [...group.children, newCondition()] })
                    }
                    className={ADD_BUTTON}
                >
                    <Plus className="h-3.5 w-3.5" />
                    condition
                </button>
                <button
                    type="button"
                    aria-label="add group"
                    onClick={() =>
                        onChange({
                            ...group,
                            children: [...group.children, emptyGroup("all", [newCondition()])],
                        })
                    }
                    className={ADD_BUTTON}
                >
                    <Plus className="h-3.5 w-3.5" />
                    group
                </button>
            </div>
        </div>
    );
}

/** One condition's row: the field decides which operators are valid, and what its value is asked for as. */
function ConditionRow({
    rule,
    onChange,
    onRemove,
}: {
    rule: RuleCondition;
    onChange: (rule: RuleCondition) => void;
    onRemove: () => void;
}) {
    const known = RULE_FIELDS.some((field) => field.key === rule.field);
    return (
        <div className="flex flex-wrap items-center gap-2">
            <select
                aria-label="field"
                value={rule.field}
                onChange={(e) => onChange(conditionForField(rule, e.target.value))}
                className={cn(CONTROL, "min-w-[9rem]")}
            >
                {!known && <option value={rule.field}>{rule.field}</option>}
                {RULE_FIELDS.map((field) => (
                    <option key={field.key} value={field.key}>
                        {field.label}
                    </option>
                ))}
            </select>

            <select
                aria-label="operator"
                value={rule.op}
                onChange={(e) => onChange(conditionForOp(rule, e.target.value as RuleOp))}
                className={cn(CONTROL, "min-w-[9rem]")}
            >
                {opsForField(rule.field).map((op) => (
                    <option key={op} value={op}>
                        {OP_LABELS[op]}
                    </option>
                ))}
            </select>

            <ValueInput
                field={rule.field}
                op={rule.op}
                value={rule.value}
                onChange={(value) => onChange({ ...rule, value })}
            />

            <button
                type="button"
                aria-label="remove condition"
                title="remove condition"
                onClick={onRemove}
                className={REMOVE_BUTTON}
            >
                <X className="h-4 w-4" />
            </button>
        </div>
    );
}
