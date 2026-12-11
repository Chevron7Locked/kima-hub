"use client";

import { useState } from "react";
import { fieldDef, opNeedsValue, opTakesRange } from "../types";
import type { RuleOp, RuleValue } from "../types";
import { MOOD_OPTIONS, useAlbumOptions, useArtistOptions, useGenreOptions } from "../hooks";
import { SearchableSelect } from "./SearchableSelect";

interface ValueInputProps {
    field: string;
    op: RuleOp;
    value: RuleValue;
    onChange: (value: RuleValue) => void;
}

const NUMBER_INPUT =
    "h-9 w-28 rounded-lg border border-white/10 bg-white/5 px-2 text-sm text-white tabular-nums outline-none focus:border-brand/50 focus:ring-1 focus:ring-brand/30";

/** A number input's end: its number, or "" where the input is cleared, which is what the rule keeps. */
function numberEnd(value: string | number): number | "" {
    return typeof value === "number" && Number.isFinite(value) ? value : "";
}

/** The value an artist rule keeps: the canonical Artist.id, picked from the artist records the library holds. */
function ArtistValue({ value, onChange, label }: { value: RuleValue; onChange: (v: RuleValue) => void; label: string }) {
    const [query, setQuery] = useState("");
    const { data: options = [], isFetching } = useArtistOptions(query);
    return (
        <SearchableSelect
            value={typeof value === "string" ? value : null}
            options={options}
            onChange={(next) => onChange(next ?? "")}
            label={label}
            placeholder="search artists"
            onQueryChange={setQuery}
            isLoading={isFetching}
        />
    );
}

function AlbumValue({ value, onChange, label }: { value: RuleValue; onChange: (v: RuleValue) => void; label: string }) {
    const { data: options = [] } = useAlbumOptions();
    return (
        <SearchableSelect
            value={typeof value === "string" ? value : null}
            options={options}
            onChange={(next) => onChange(next ?? "")}
            label={label}
            placeholder="search albums"
        />
    );
}

function GenreValue({ value, onChange, label }: { value: RuleValue; onChange: (v: RuleValue) => void; label: string }) {
    const { data: options = [] } = useGenreOptions();
    return (
        <SearchableSelect
            value={typeof value === "string" ? value : null}
            options={options}
            onChange={(next) => onChange(next ?? "")}
            label={label}
            placeholder="search genres"
            allowFreeText
        />
    );
}

/** One rule's value, drawn as what its field is: text, a known record, a number, a date, a yes or no, or a range. */
export function ValueInput({ field, op, value, onChange }: ValueInputProps) {
    if (!opNeedsValue(op)) return null;
    const type = fieldDef(field).type;
    const label = fieldDef(field).label;

    if (opTakesRange(op)) {
        const range = Array.isArray(value) ? [value[0], value[1]] : ["", ""];
        const setEnd = (index: 0 | 1, end: string | number) => {
            const from = index === 0 ? end : range[0];
            const to = index === 1 ? end : range[1];
            onChange(type === "date" ? [String(from), String(to)] : [numberEnd(from), numberEnd(to)]);
        };
        return (
            <span className="flex flex-wrap items-center gap-1.5">
                <input
                    type={type === "date" ? "date" : "number"}
                    value={String(range[0])}
                    aria-label={`${label} from`}
                    onChange={(e) => setEnd(0, type === "date" ? e.target.value : e.target.valueAsNumber)}
                    className={NUMBER_INPUT}
                />
                <span className="text-xs text-[var(--text-muted)]">and</span>
                <input
                    type={type === "date" ? "date" : "number"}
                    value={String(range[1])}
                    aria-label={`${label} to`}
                    onChange={(e) => setEnd(1, type === "date" ? e.target.value : e.target.valueAsNumber)}
                    className={NUMBER_INPUT}
                />
            </span>
        );
    }

    switch (type) {
        case "artist":
            return <ArtistValue value={value} onChange={onChange} label={label} />;
        case "album":
            return <AlbumValue value={value} onChange={onChange} label={label} />;
        case "genre":
            return <GenreValue value={value} onChange={onChange} label={label} />;
        case "mood":
            return (
                <SearchableSelect
                    value={typeof value === "string" ? value : null}
                    options={MOOD_OPTIONS}
                    onChange={(next) => onChange(next ?? "")}
                    label={label}
                    placeholder="choose mood"
                />
            );
        case "number":
            return (
                <input
                    type="number"
                    value={typeof value === "number" ? value : ""}
                    aria-label={label}
                    onChange={(e) => onChange(numberEnd(e.target.valueAsNumber))}
                    className={NUMBER_INPUT}
                />
            );
        case "date":
            return (
                <input
                    type="date"
                    value={typeof value === "string" ? value : ""}
                    aria-label={label}
                    onChange={(e) => onChange(e.target.value)}
                    className={NUMBER_INPUT}
                />
            );
        case "boolean":
            return (
                <select
                    value={value === true ? "yes" : "no"}
                    aria-label={label}
                    onChange={(e) => onChange(e.target.value === "yes")}
                    className="h-9 rounded-lg border border-white/10 bg-white/5 px-2 text-sm text-white outline-none focus:border-brand/50"
                >
                    <option value="yes">yes</option>
                    <option value="no">no</option>
                </select>
            );
        default:
            return (
                <input
                    type="text"
                    value={typeof value === "string" ? value : ""}
                    aria-label={label}
                    onChange={(e) => onChange(e.target.value)}
                    className="h-9 w-44 rounded-lg border border-white/10 bg-white/5 px-2 text-sm text-white outline-none focus:border-brand/50 focus:ring-1 focus:ring-brand/30"
                />
            );
    }
}
