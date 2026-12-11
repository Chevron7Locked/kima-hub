"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, X } from "lucide-react";
import { cn } from "@/lib/cn";
import type { ValueOption } from "../hooks";

interface SearchableSelectProps {
    value: string | null;
    options: ValueOption[];
    onChange: (value: string | null) => void;
    /** Lowercase, like every word of the interface; read aloud as the field's name. */
    label: string;
    placeholder?: string;
    /** Lets the typed text itself be the value, for what a known-values list cannot cover (a genre substring). */
    allowFreeText?: boolean;
    /** Asks for options as the user types, instead of only filtering the loaded ones. */
    onQueryChange?: (query: string) => void;
    isLoading?: boolean;
    disabled?: boolean;
}

/**
 * A known-value picker over a searchable list: artists and albums by their canonical ids, genres and moods by their
 * text. The typed text filters the list (and, with `onQueryChange`, asks the server); arrow keys move the choice and
 * Enter takes it, so it works without a pointer.
 */
export function SearchableSelect({
    value,
    options,
    onChange,
    label,
    placeholder = "search",
    allowFreeText = false,
    onQueryChange,
    isLoading = false,
    disabled = false,
}: SearchableSelectProps) {
    const listId = useId();
    const [query, setQuery] = useState("");
    const [open, setOpen] = useState(false);
    const [highlight, setHighlight] = useState(0);
    const rootRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    const chosen = options.find((option) => option.value === value);
    // What the box shows: the search text while searching, the chosen label otherwise.
    const shown = open ? query : (chosen?.label ?? (value && allowFreeText ? value : ""));

    useEffect(() => {
        if (!open) return;
        const close = (event: MouseEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) {
                setOpen(false);
                setQuery("");
            }
        };
        document.addEventListener("mousedown", close);
        return () => document.removeEventListener("mousedown", close);
    }, [open]);

    const filtered = options.filter((option) => option.label.toLowerCase().includes(query.trim().toLowerCase()));
    const typedChoice = allowFreeText && query.trim().length > 0 && !filtered.some((o) => o.value === query.trim());
    const rows = typedChoice ? [...filtered, { value: query.trim(), label: query.trim() }] : filtered;

    const take = (option: ValueOption) => {
        onChange(option.value);
        setOpen(false);
        setQuery("");
        inputRef.current?.focus();
    };

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
                setOpen(true);
                return;
            }
            const step = event.key === "ArrowDown" ? 1 : -1;
            setHighlight((index) => (index + step + rows.length) % Math.max(rows.length, 1));
        } else if (event.key === "Enter") {
            event.preventDefault();
            const picked = rows[highlight];
            if (open && picked) take(picked);
            else if (allowFreeText && query.trim()) take({ value: query.trim(), label: query.trim() });
        } else if (event.key === "Escape") {
            // Used here: page-wide Escape handlers (TV Back) leave a handled key alone.
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            setQuery("");
        }
    };

    return (
        <div ref={rootRef} className="relative min-w-0">
            <div
                className={cn(
                    "flex h-9 items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2",
                    "focus-within:border-brand/50 focus-within:ring-1 focus-within:ring-brand/30",
                    disabled && "opacity-50",
                )}
            >
                <input
                    ref={inputRef}
                    type="text"
                    role="combobox"
                    aria-label={label}
                    aria-expanded={open}
                    aria-controls={listId}
                    aria-autocomplete="list"
                    aria-activedescendant={open && rows[highlight] ? `${listId}-${highlight}` : undefined}
                    value={shown}
                    placeholder={placeholder}
                    disabled={disabled}
                    onFocus={() => setOpen(true)}
                    onChange={(event) => {
                        setQuery(event.target.value);
                        setHighlight(0);
                        setOpen(true);
                        onQueryChange?.(event.target.value);
                    }}
                    onKeyDown={onKeyDown}
                    className="min-w-0 flex-1 bg-transparent text-sm text-white outline-none placeholder:text-[var(--text-muted)]"
                />
                {value && !disabled && (
                    <button
                        type="button"
                        aria-label={`clear ${label}`}
                        title={`clear ${label}`}
                        onClick={() => {
                            onChange(null);
                            setQuery("");
                            inputRef.current?.focus();
                        }}
                        className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:text-white"
                    >
                        <X className="h-3.5 w-3.5" />
                    </button>
                )}
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            </div>

            {open && (
                <ul
                    id={listId}
                    role="listbox"
                    aria-label={label}
                    className="absolute left-0 right-0 top-full z-(--z-dropdown) mt-1 max-h-56 overflow-y-auto rounded-lg border border-white/10 bg-[var(--bg-hover)] py-1 shadow-lg"
                >
                    {isLoading && rows.length === 0 && (
                        <li className="px-3 py-2 text-xs text-[var(--text-muted)]">searching</li>
                    )}
                    {!isLoading && rows.length === 0 && (
                        <li className="px-3 py-2 text-xs text-[var(--text-muted)]">nothing matches</li>
                    )}
                    {rows.map((option, index) => (
                        <li
                            key={option.value}
                            id={`${listId}-${index}`}
                            role="option"
                            aria-selected={option.value === value}
                            onMouseEnter={() => setHighlight(index)}
                            onMouseDown={(event) => {
                                // On mousedown, so the input's blur cannot close the list first.
                                event.preventDefault();
                                take(option);
                            }}
                            className={cn(
                                "flex cursor-pointer items-center gap-2 px-3 py-2 text-sm",
                                index === highlight ? "bg-white/10 text-white" : "text-[var(--text-secondary)]",
                                option.value === value && "text-brand",
                            )}
                        >
                            <span className="min-w-0 flex-1 truncate">{option.label}</span>
                            {option.value === value && <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
