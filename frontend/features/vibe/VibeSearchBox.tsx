"use client";

import { useRef, useState, type ReactNode } from "react";
import { Search, X } from "lucide-react";
import type { LibraryMatches } from "./librarySearch";
import { useVibeSearch, VibeSearchResults } from "./useVibeSearch";

interface VibeSearchBoxProps {
    /** `toolbar` is the desktop box with its matches dropping from it; `sheet` is the phone's, matches below it. */
    variant: "toolbar" | "sheet";
    /** Gets the query 150 ms after typing stops. */
    onSearch: (query: string) => void;
    /** Matches for the current query, or null when not searching. */
    results: LibraryMatches | null;
    onPick: (trackId: string) => void;
    /** The box was emptied by its clear button or Escape; the page clears what the search highlighted. */
    onClear?: () => void;
    /** Bumped by the page whenever everything is cleared, so the box empties too. */
    clearSignal: number;
    /** What the box starts with: the page's query, so a box mounted by a layout flip keeps the search under way. */
    initialQuery?: string;
    /** Sheet: every change to what is typed. */
    onType?: (query: string) => void;
    /** Sheet: kept out of reach (the sheet's lowest stop). */
    inert?: boolean;
    /** Sheet: shown under the box while there is nothing to list. */
    children?: ReactNode;
}

/** The vibe page's search combobox: its keys, clear button and matches live here, for the toolbar and the sheet. */
export function VibeSearchBox({
    variant,
    onSearch,
    results,
    onPick,
    onClear,
    clearSignal,
    initialQuery,
    onType,
    inert,
    children,
}: VibeSearchBoxProps) {
    const sheet = variant === "sheet";
    const [open, setOpen] = useState(false);
    const inputRef = useRef<HTMLInputElement>(null);

    const { query, setQuery, activeIndex, setActive, searching, onResultKey } = useVibeSearch({
        onSearch,
        results,
        onPick: (id) => pick(id),
        clearSignal,
        initialQuery,
    });

    function pick(id: string) {
        onPick(id);
        if (sheet) setQuery("");
        else {
            setOpen(false);
            inputRef.current?.blur();
        }
    }

    const clear = () => {
        setQuery("");
        onClear?.();
        inputRef.current?.focus();
    };

    const listed = sheet ? searching : open && searching;
    const matches = listed && results ? results : null;

    const field = (
        <>
            <Search
                className={`pointer-events-none absolute top-1/2 h-4 w-4 -translate-y-1/2 text-white/55 ${sheet ? "left-6" : "left-2.5"}`}
            />
            <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-expanded={listed}
                aria-controls={listed ? "vibe-search-results" : undefined}
                aria-autocomplete="list"
                aria-activedescendant={matches && matches.top.length > 0 ? `vibe-result-${activeIndex}` : undefined}
                value={query}
                onChange={(event) => {
                    const next = event.target.value;
                    setQuery(next);
                    setOpen(true);
                    onType?.(next);
                }}
                onFocus={() => setOpen(true)}
                onBlur={() => setOpen(false)}
                onKeyDown={(event) => {
                    if (event.key === "Escape" && query && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        clear();
                        return;
                    }
                    if (listed) onResultKey(event);
                }}
                placeholder="find a track or artist"
                aria-label="search tracks or artists"
                className={
                    sheet
                        ? "h-11 w-full rounded-full bg-white/[0.06] pl-10 pr-10 text-[15px] text-white placeholder-white/55 caret-[var(--color-brand)] outline-none focus:bg-white/[0.09]"
                        : "h-9 w-64 rounded-lg bg-white/[0.04] pl-8 pr-8 text-sm text-white placeholder-white/55 caret-[var(--color-brand)] outline-none transition-colors focus:bg-white/[0.07]"
                }
            />
            {query && (
                <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={clear}
                    aria-label="clear search"
                    className={
                        sheet
                            ? "absolute right-3 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-white/60 hover:text-white"
                            : "absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center justify-center rounded-full p-1 text-white/60 hover:text-white"
                    }
                >
                    <X className="h-3.5 w-3.5" />
                </button>
            )}
        </>
    );

    if (!sheet) {
        return (
            <div className="relative">
                {field}
                {matches && (
                    <VibeSearchResults
                        results={matches}
                        query={query}
                        activeIndex={activeIndex}
                        onHover={setActive}
                        onPick={pick}
                        keepFocus
                        className="vibe-glass vibe-glass--solid absolute left-0 top-full z-10 mt-2 w-full min-w-72 overflow-hidden rounded-xl py-1"
                    />
                )}
            </div>
        );
    }

    return (
        <>
            <div className="relative shrink-0 px-3 pb-2">{field}</div>
            {matches ? (
                <VibeSearchResults
                    results={matches}
                    query={query}
                    activeIndex={activeIndex}
                    onHover={setActive}
                    onPick={pick}
                    inert={inert}
                    className="flex-1 overflow-y-auto overscroll-contain border-t border-white/5 py-1"
                />
            ) : (
                <div inert={inert} className="flex min-h-0 flex-1 flex-col">
                    {children}
                </div>
            )}
        </>
    );
}
