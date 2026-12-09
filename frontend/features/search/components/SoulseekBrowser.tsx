"use client";

import { useState, useMemo, useCallback, useRef, useEffect, type ReactNode } from "react";
import { CASCADE_WINDOW_MS } from "@/lib/motion";
import { Download, CheckCircle, Music, List, Users } from "lucide-react";
import { cn } from "@/lib/cn";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { describeResult, downloadButtonLabel, formatFileSize, getQualityBadge, qualityScore, resultKey } from "./soulseekHelpers";
import type {
    SoulseekResult,
    SoulseekSortField,
    SoulseekViewMode,
    SoulseekFormatFilter,
} from "../types";
import { Button } from "@/components/ui/Button";
import { Disclosure } from "@/components/ui/Disclosure";
import { usePublicConfig } from "@/hooks/useQueries";
import { useIsTV } from "@/lib/tv-utils";
import { plural } from "@/lib/format";
import { ACQUIRE_LOCKED } from "@/lib/acquire";

interface SoulseekBrowserProps {
    results: SoulseekResult[];
    isSearching: boolean;
    isPolling: boolean;
    uniqueUserCount: number;
    startedFiles: Set<string>;
    onDownload: (result: SoulseekResult) => void;
    onBulkDownload: (results: SoulseekResult[]) => void;
}

const PAGE_SIZE = 100;

const FORMAT_PILLS: { label: string; value: SoulseekFormatFilter }[] = [
    { label: "All", value: "all" },
    { label: "FLAC", value: "flac" },
    { label: "320+", value: "320" },
    { label: "256+", value: "256" },
];

const VIEW_MODES: { label: string; value: SoulseekViewMode; Icon: typeof List }[] = [
    { label: "flat list", value: "flat", Icon: List },
    { label: "group by user", value: "grouped", Icon: Users },
];

const SORT_OPTIONS: { label: string; value: SoulseekSortField }[] = [
    { label: "Quality", value: "quality" },
    { label: "Bitrate", value: "bitrate" },
    { label: "Size", value: "size" },
    { label: "Filename", value: "filename" },
];

const RESULT_GRID =
    "grid grid-cols-[32px_1fr_minmax(80px,120px)_80px_80px_80px_44px] gap-2 px-3 py-2";

export function SoulseekBrowser({
    results,
    isSearching,
    isPolling,
    uniqueUserCount,
    startedFiles,
    onDownload,
    onBulkDownload,
}: SoulseekBrowserProps) {
    // Disabled until the server answers; the operator-only message only once it has said no.
    const { canAcquire, locked } = usePublicConfig();
    // A TV remote moves between buttons, and a native dropdown's list may not take it: there the sort is switches.
    const tv = useIsTV();
    const [formatFilters, setFormatFilters] = useState<Set<SoulseekFormatFilter>>(new Set(["all"]));
    const [sortField, setSortField] = useState<SoulseekSortField>("quality");
    const [viewMode, setViewMode] = useState<SoulseekViewMode>("flat");
    const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
    const [displayLimit, setDisplayLimit] = useState(PAGE_SIZE);
    const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
    const [groupsInitialized, setGroupsInitialized] = useState(false);

    const isActive = isSearching || isPolling;

    const handleFormatToggle = useCallback((filter: SoulseekFormatFilter) => {
        setFormatFilters((prev) => {
            if (filter === "all") return prev.size === 1 && prev.has("all") ? prev : new Set(["all"]);
            const next = new Set(prev);
            next.delete("all");
            if (next.has(filter)) {
                next.delete(filter);
            } else {
                next.add(filter);
            }
            return next.size === 0 ? new Set<SoulseekFormatFilter>(["all"]) : next;
        });
    }, []);

    const filtered = useMemo(() => {
        if (formatFilters.has("all")) return results;
        return results.filter((r) => {
            if (formatFilters.has("flac") && r.format === "flac") return true;
            if (formatFilters.has("320") && r.bitrate >= 320) return true;
            if (formatFilters.has("256") && r.bitrate >= 256) return true;
            return false;
        });
    }, [results, formatFilters]);

    const sorted = useMemo(() => {
        const copy = [...filtered];
        switch (sortField) {
            case "quality":
                return copy.sort((a, b) => qualityScore(b) - qualityScore(a));
            case "bitrate":
                return copy.sort((a, b) => b.bitrate - a.bitrate);
            case "size":
                return copy.sort((a, b) => b.size - a.size);
            case "filename":
                return copy.sort((a, b) => a.filename.localeCompare(b.filename));
        }
    }, [filtered, sortField]);

    // Paging starts over when the filter or sort changes or a new search replaces the results, not as a batch arrives.
    const [paged, setPaged] = useState({ formatFilters, sortField, count: results.length });
    if (paged.formatFilters !== formatFilters || paged.sortField !== sortField || paged.count !== results.length) {
        const restarted = paged.formatFilters !== formatFilters || paged.sortField !== sortField || results.length < paged.count;
        if (restarted) setDisplayLimit(PAGE_SIZE);
        setPaged({ formatFilters, sortField, count: results.length });
    }

    const displayResults = sorted.slice(0, displayLimit);
    const hasMore = displayLimit < sorted.length;
    const sentinelRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const sentinel = sentinelRef.current;
        if (!sentinel) return;

        const observer = new IntersectionObserver(
            (entries) => {
                if (entries[0].isIntersecting) {
                    setDisplayLimit((prev) => prev + PAGE_SIZE);
                }
            },
            { rootMargin: "200px" },
        );

        observer.observe(sentinel);
        return () => observer.disconnect();
    }, [hasMore]);

    const grouped = useMemo(() => {
        const map = new Map<string, SoulseekResult[]>();
        for (const r of sorted) {
            const list = map.get(r.username) || [];
            list.push(r);
            map.set(r.username, list);
        }
        return map;
    }, [sorted]);

    // Auto-expand first 3 groups on initial render
    if (!groupsInitialized && grouped.size > 0) {
        const firstThree = new Set(Array.from(grouped.keys()).slice(0, 3));
        setExpandedGroups(firstThree);
        setGroupsInitialized(true);
    }

    const toggleGroup = useCallback((username: string) => {
        setExpandedGroups((prev) => {
            const next = new Set(prev);
            if (next.has(username)) {
                next.delete(username);
            } else {
                next.add(username);
            }
            return next;
        });
    }, []);

    const toggleSelect = useCallback((key: string) => {
        setSelectedKeys((prev) => {
            const next = new Set(prev);
            if (next.has(key)) {
                next.delete(key);
            } else {
                next.add(key);
            }
            return next;
        });
    }, []);

    const toggleSelectAll = useCallback(() => {
        const visibleKeys = displayResults.map(resultKey);
        const visible = new Set(visibleKeys);
        setSelectedKeys((prev) => {
            const allSelected = visibleKeys.every((k) => prev.has(k));
            if (allSelected) return new Set([...prev].filter((k) => !visible.has(k)));
            return new Set([...prev, ...visibleKeys]);
        });
    }, [displayResults]);

    // A file already started is not sent again, so it is not counted.
    const selectedResults = useMemo(
        () => sorted.filter((r) => selectedKeys.has(resultKey(r)) && !startedFiles.has(resultKey(r))),
        [sorted, selectedKeys, startedFiles],
    );

    const handleBulkDownloadClick = useCallback(() => {
        if (selectedResults.length > 0) {
            onBulkDownload(selectedResults);
        }
    }, [selectedResults, onBulkDownload]);

    if (results.length === 0 && !isActive) {
        return (
            <div className="flex flex-col items-center justify-center py-16 text-center">
                <Music className="w-12 h-12 text-[var(--text-muted)] mb-3" />
                <p className="text-[var(--text-secondary)]">No Soulseek results found</p>
            </div>
        );
    }

    return (
        <div className="space-y-4">
            <div className="flex items-center gap-3 px-4 py-3 bg-[#181818] rounded-lg">
                {isActive ? (
                    <>
                        <GradientSpinner size="sm" />
                        <span className="text-sm text-[var(--text-primary)]">
                            Searching... {plural(results.length, "result")} from {plural(uniqueUserCount, "user")}
                        </span>
                    </>
                ) : (
                    <span className="text-sm text-[var(--text-secondary)]">
                        Search complete &mdash; {plural(results.length, "result")} from {plural(uniqueUserCount, "user")}
                    </span>
                )}
            </div>

            <div data-tv-section="search-soulseek-controls" className="flex min-h-[44px] flex-wrap items-center gap-3">
                <div className="flex gap-1.5">
                    {FORMAT_PILLS.map((pill) => (
                        <FilterPill
                            key={pill.value}
                            pressed={formatFilters.has(pill.value)}
                            onClick={() => handleFormatToggle(pill.value)}
                        >
                            {pill.label}
                        </FilterPill>
                    ))}
                </div>

                {tv ? (
                    <div role="group" aria-label="sort by" className="flex gap-1.5">
                        {SORT_OPTIONS.map((opt) => (
                            <FilterPill key={opt.value} pressed={sortField === opt.value} onClick={() => setSortField(opt.value)}>
                                {opt.label.toLowerCase()}
                            </FilterPill>
                        ))}
                    </div>
                ) : (
                    <select
                        aria-label="sort by"
                        value={sortField}
                        onChange={(e) => setSortField(e.target.value as SoulseekSortField)}
                        className="bg-[#282828] text-sm text-[var(--text-primary)] rounded-md px-3 py-1.5 border border-white/10 focus:outline-none focus:border-[var(--color-brand)]/50"
                    >
                        {SORT_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                                {opt.label.toLowerCase()}
                            </option>
                        ))}
                    </select>
                )}

                <div className="flex gap-1 bg-[#282828] rounded-md p-0.5">
                    {VIEW_MODES.map(({ value, label, Icon }) => (
                        <button
                            key={value}
                            type="button"
                            data-tv-card
                            aria-pressed={viewMode === value}
                            aria-label={label}
                            title={label}
                            onClick={() => setViewMode(value)}
                            className={cn(
                                "p-1.5 rounded transition-colors",
                                viewMode === value
                                    ? "bg-white/10 text-white"
                                    : "text-[var(--text-muted)] hover:text-gray-300",
                            )}
                        >
                            <Icon className="w-4 h-4" />
                        </button>
                    ))}
                </div>

                {selectedResults.length > 0 && (
                    <Button
                        variant="primary"
                        // A disabled button cannot take focus, so it is no card: the remote would stall on it.
                        data-tv-card={canAcquire || undefined}
                        onClick={handleBulkDownloadClick}
                        disabled={!canAcquire}
                        title={locked ? ACQUIRE_LOCKED : undefined}
                        className="ml-auto"
                    >
                        <Download className="w-4 h-4" />
                        Download {selectedResults.length} selected
                    </Button>
                )}
            </div>

            {viewMode === "flat" ? (
                <FlatView
                    results={displayResults}
                    selectedKeys={selectedKeys}
                    startedFiles={startedFiles}
                    onToggleSelect={toggleSelect}
                    onToggleSelectAll={toggleSelectAll}
                    onDownload={onDownload}
                />
            ) : (
                <GroupedView
                    grouped={grouped}
                    expandedGroups={expandedGroups}
                    selectedKeys={selectedKeys}
                    startedFiles={startedFiles}
                    onToggleGroup={toggleGroup}
                    onToggleSelect={toggleSelect}
                    onDownload={onDownload}
                />
            )}

            {viewMode === "flat" && hasMore && (
                <div ref={sentinelRef} className="flex items-center justify-center py-4">
                    <span className="text-xs text-[var(--text-muted)]">
                        Showing {displayResults.length} of {plural(sorted.length, "result")}
                    </span>
                </div>
            )}
        </div>
    );
}

/** A pill the remote can reach, pressed while its filter or sort is on. */
function FilterPill({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
    return (
        <button
            type="button"
            data-tv-card
            aria-pressed={pressed}
            onClick={onClick}
            className={cn(
                "px-3 py-1.5 text-xs font-semibold rounded-full transition-colors",
                pressed
                    ? "bg-[var(--color-brand)]/20 text-brand"
                    : "bg-[#282828] text-[var(--text-secondary)] hover:text-white hover:bg-[#333]",
            )}
        >
            {children}
        </button>
    );
}

/** A checkbox the remote can reach: Enter ticks it, as Space does, for any keyboard. */
function RemoteCheckbox({ checked, onToggle, label }: { checked: boolean; onToggle: () => void; label: string }) {
    return (
        <input
            type="checkbox"
            data-tv-card
            aria-label={label}
            checked={checked}
            onChange={onToggle}
            onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                onToggle();
            }}
            className="w-3.5 h-3.5 in-[.tv-mode]:size-5 accent-[var(--color-brand)] cursor-pointer"
        />
    );
}

/** Each result's list key: the file's identity, then a count for a peer that lists the same path twice. */
function rowKeys(results: SoulseekResult[]): string[] {
    const seen = new Map<string, number>();
    return results.map((r) => {
        const key = resultKey(r);
        const n = seen.get(key) ?? 0;
        seen.set(key, n + 1);
        return n === 0 ? key : `${key}#${n}`;
    });
}

// --- Flat View ---

interface FlatViewProps {
    results: SoulseekResult[];
    selectedKeys: Set<string>;
    startedFiles: Set<string>;
    onToggleSelect: (key: string) => void;
    onToggleSelectAll: () => void;
    onDownload: (result: SoulseekResult) => void;
}

function FlatView({
    results,
    selectedKeys,
    startedFiles,
    onToggleSelect,
    onToggleSelectAll,
    onDownload,
}: FlatViewProps) {
    const allSelected = results.length > 0 && results.every((r) => selectedKeys.has(resultKey(r)));
    const keys = rowKeys(results);

    return (
        <div>
            <div
                data-tv-section="search-soulseek-select-all"
                className={cn(RESULT_GRID, "text-xs text-[var(--text-muted)] border-b border-white/5")}
            >
                <div className="flex items-center justify-center">
                    <RemoteCheckbox checked={allSelected} onToggle={onToggleSelectAll} label="select all shown" />
                </div>
                <div>Title</div>
                <div>User</div>
                <div className="hidden md:block">Format</div>
                <div className="hidden md:block text-right">Bitrate</div>
                <div className="hidden md:block text-right">Size</div>
                <div />
            </div>

            {results.map((result, index) => (
                <ResultRow
                    key={keys[index]}
                    result={result}
                    selectedKeys={selectedKeys}
                    startedFiles={startedFiles}
                    onToggleSelect={onToggleSelect}
                    onDownload={onDownload}
                    animationDelay={index * Math.round(CASCADE_WINDOW_MS / Math.max(results.length, 1))}
                />
            ))}
        </div>
    );
}

// --- Result Row ---

interface ResultRowProps {
    result: SoulseekResult;
    selectedKeys: Set<string>;
    startedFiles: Set<string>;
    onToggleSelect: (key: string) => void;
    onDownload: (result: SoulseekResult) => void;
    /** Rows of the flat list rise in a cascade, each this far behind the one above; grouped rows do not animate. */
    animationDelay?: number;
}

/**
 * A row is its own TV section, and all rows share one name, so the remote's column (box or download) carries from row
 * to row, and Up then Down through select-all or a group header returns to the column last used in a row.
 */
function ResultRow({
    result,
    selectedKeys,
    startedFiles,
    onToggleSelect,
    onDownload,
    animationDelay,
}: ResultRowProps) {
    // Disabled until the server answers; the operator-only message only once it has said no.
    const { canAcquire, locked } = usePublicConfig();
    const key = resultKey(result);
    const isSelected = selectedKeys.has(key);
    const isStarted = startedFiles.has(key);
    const parsed = describeResult(result);

    return (
        <div
            data-tv-section="search-soulseek-row"
            className={cn(RESULT_GRID, "items-center hover:bg-white/5 transition-colors rounded", animationDelay !== undefined && "animate-rise")}
            style={animationDelay !== undefined ? { animationDelay: `${animationDelay}ms` } : undefined}
        >
            <div className="flex items-center justify-center">
                <RemoteCheckbox checked={isSelected} onToggle={() => onToggleSelect(key)} label={`select ${parsed.title}`} />
            </div>

            <div className="min-w-0">
                <p className="text-sm text-white truncate">{parsed.title}</p>
                <p className="text-xs text-[var(--text-muted)] truncate">{parsed.artist}</p>
            </div>

            <div className="text-xs text-[var(--text-secondary)] truncate">{result.username}</div>

            <div className="hidden md:block">{getQualityBadge(result)}</div>

            <div className="hidden md:block text-xs text-[var(--text-secondary)] text-right tabular-nums">
                {result.bitrate}k
            </div>

            <div className="hidden md:block text-xs text-[var(--text-secondary)] text-right tabular-nums">
                {formatFileSize(result.size)}
            </div>

            <div className="flex items-center justify-center">
                <button
                    // Not disabled once started: a disabled button loses focus, and the remote with it.
                    data-tv-card={canAcquire || undefined}
                    onClick={() => {
                        if (!isStarted) onDownload(result);
                    }}
                    disabled={!canAcquire}
                    aria-disabled={isStarted || undefined}
                    title={locked ? ACQUIRE_LOCKED : undefined}
                    aria-label={downloadButtonLabel(locked, isStarted)}
                    className={cn(
                        "p-1.5 rounded-full transition-colors",
                        isStarted
                            ? "text-success cursor-not-allowed"
                            : !canAcquire
                              ? "text-brand opacity-40 cursor-not-allowed"
                              : "text-brand hover:bg-brand/10",
                    )}
                >
                    {isStarted ? (
                        <CheckCircle className="w-4 h-4" />
                    ) : (
                        <Download className="w-4 h-4" />
                    )}
                </button>
            </div>
        </div>
    );
}

// --- Grouped View ---

interface GroupedViewProps {
    grouped: Map<string, SoulseekResult[]>;
    expandedGroups: Set<string>;
    selectedKeys: Set<string>;
    startedFiles: Set<string>;
    onToggleGroup: (username: string) => void;
    onToggleSelect: (key: string) => void;
    onDownload: (result: SoulseekResult) => void;
}

function GroupedView({
    grouped,
    expandedGroups,
    selectedKeys,
    startedFiles,
    onToggleGroup,
    onToggleSelect,
    onDownload,
}: GroupedViewProps) {
    return (
        <div className="space-y-1">
            {Array.from(grouped.entries()).map(([username, userResults]) => {
                const keys = rowKeys(userResults);

                return (
                    <Disclosure
                        key={username}
                        open={expandedGroups.has(username)}
                        onToggle={() => onToggleGroup(username)}
                        label={username}
                        tvSection="search-soulseek-group"
                        count={plural(userResults.length, "file")}
                        regionClassName="p-2"
                    >
                        {userResults.map((result, index) => (
                            <ResultRow
                                key={keys[index]}
                                result={result}
                                selectedKeys={selectedKeys}
                                startedFiles={startedFiles}
                                onToggleSelect={onToggleSelect}
                                onDownload={onDownload}
                            />
                        ))}
                    </Disclosure>
                );
            })}
        </div>
    );
}
