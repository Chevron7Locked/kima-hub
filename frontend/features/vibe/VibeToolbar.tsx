"use client";

import { Waypoints, Blend, X } from "lucide-react";
import type { LibraryMatches } from "./librarySearch";
import type { VibeMode } from "./types";
import { VibeSearchBox } from "./VibeSearchBox";

interface VibeToolbarProps {
    mode: VibeMode;
    /** Phones and tablets: the tools become a rail on the right edge and the search lives in the sheet. */
    compact: boolean;
    onSearch: (query: string) => void;
    /** Matches for the current query, or null when not searching. */
    results: LibraryMatches | null;
    onPickResult: (trackId: string) => void;
    onPathMode: () => void;
    onAlchemyMode: () => void;
    onReset: () => void;
    /** Bumped by the page whenever everything is cleared, so the search box empties too. */
    clearSignal: number;
    /** The query under way, so the search box mounted after a layout flip keeps it. */
    initialQuery: string;
}

const TOOL = "flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40";
const RAIL_TOOL = "vibe-glass flex h-11 w-11 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40";

export function VibeToolbar({ mode, compact, onSearch, results, onPickResult, onPathMode, onAlchemyMode, onReset, clearSignal, initialQuery }: VibeToolbarProps) {
    const pathOn = mode === "path-picking";
    const blendOn = mode === "alchemy";

    if (compact) {
        return (
            <div className="absolute right-3 top-[7.25rem] z-(--z-scene) flex flex-col gap-2 landscape-short:right-3 landscape-short:top-[max(0.75rem,env(safe-area-inset-top))] landscape-short:flex-row" role="toolbar" aria-label="map tools">
                <button
                    type="button"
                    onClick={onPathMode}
                    aria-pressed={pathOn}
                    className={`${RAIL_TOOL} ${pathOn ? "text-[var(--color-brand)]" : "text-white/80"}`}
                    aria-label="song path: build a queue that glides from one track to another"
                >
                    <Waypoints className="h-[18px] w-[18px]" />
                </button>
                <button
                    type="button"
                    onClick={onAlchemyMode}
                    aria-pressed={blendOn}
                    className={`${RAIL_TOOL} ${blendOn ? "text-[var(--color-brand)]" : "text-white/80"}`}
                    aria-label="blend: mix tracks you like (and ones you don't) into a new playlist"
                >
                    <Blend className="h-[18px] w-[18px]" />
                </button>
                {mode !== "idle" && (
                    <button type="button" onClick={onReset} className={`${RAIL_TOOL} text-white/80`} aria-label="clear highlights and paths">
                        <X className="h-[18px] w-[18px]" />
                    </button>
                )}
            </div>
        );
    }

    return (
        <div className="vibe-glass absolute left-1/2 top-[max(1rem,env(safe-area-inset-top))] z-(--z-scene) flex w-max max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 rounded-xl p-1">
            <VibeSearchBox
                variant="toolbar"
                onSearch={onSearch}
                results={results}
                onPick={onPickResult}
                onClear={onReset}
                clearSignal={clearSignal}
                initialQuery={initialQuery}
            />
            <button
                type="button"
                onClick={onPathMode}
                aria-pressed={pathOn}
                className={`${TOOL} ${pathOn ? "bg-white/15 text-white" : "text-white/75 hover:bg-white/[0.07] hover:text-white"}`}
                title="song path: build a queue that glides from one track to another"
                aria-label="song path: build a queue that glides from one track to another"
            >
                <Waypoints className="h-4 w-4" />
                <span>Song Path</span>
            </button>
            <button
                type="button"
                onClick={onAlchemyMode}
                aria-pressed={blendOn}
                className={`${TOOL} ${blendOn ? "bg-white/15 text-white" : "text-white/75 hover:bg-white/[0.07] hover:text-white"}`}
                title="blend: mix tracks you like (and ones you don't) into a new playlist"
                aria-label="blend: mix tracks you like (and ones you don't) into a new playlist"
            >
                <Blend className="h-4 w-4" />
                <span>Blend</span>
            </button>
            {mode !== "idle" && (
                <button
                    type="button"
                    onClick={onReset}
                    className={`${TOOL} text-white/75 hover:bg-white/[0.07] hover:text-white`}
                    title="clear highlights and paths"
                    aria-label="clear highlights and paths"
                >
                    <X className="h-4 w-4" />
                </button>
            )}
        </div>
    );
}
