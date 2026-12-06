"use client";

import { Fragment, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { Music, Pause, Play } from "lucide-react";
import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/format";
import { CachedImage } from "@/components/ui/CachedImage";

const CONTROL_SELECTOR = "button, a[href], input, select, textarea, [role='button'], [role='menuitem']";

/** The gesture started on the row itself: not on a control in it, nor in a menu portalled out of it. */
function startsOnRowBody(event: React.SyntheticEvent<HTMLDivElement>): boolean {
    const row = event.currentTarget;
    const target = event.target;
    if (!(target instanceof Element) || !row.contains(target)) return false;
    const control = target.closest(CONTROL_SELECTOR);
    return control === null || control === row || !row.contains(control);
}

/**
 * A numbered song row: its number (a play button on hover or focus, a pulsing note while it plays), cover, title over
 * subtitle, the caller's columns from the medium breakpoint up, then actions and length. `columns` is the grid class.
 */
export function TrackRow({
    index,
    trackNumber,
    current,
    playing,
    onPlay,
    title,
    subtitle,
    coverUrl,
    titleBadge,
    playLabels,
    unplayable,
    columns,
    extras,
    actions,
    duration,
    className,
    style,
    rowProps,
    onDoubleClick,
    onTouchEnd,
}: {
    index: number;
    /** The number shown, when the song has one of its own (a track number, or disc and track as "2-03"). */
    trackNumber?: number | string;
    /** This row's song is the player's song. */
    current: boolean;
    /** The player is playing it right now (not paused). */
    playing: boolean;
    onPlay: () => void;
    title: string;
    /** Text, or links (the artist and album on a search result). */
    subtitle: ReactNode;
    /** Omit it for a list whose songs share one cover (an album); `null` shows the placeholder for a missing cover. */
    coverUrl?: string | null;
    titleBadge?: ReactNode;
    /** How the play button is worded when the list plays something other than the song itself, such as a preview. */
    playLabels?: { play: string; pause: string };
    /** Why this row cannot play. The row is dimmed with this as its tooltip, and its play button refuses the press. */
    unplayable?: string;
    /**
     * The grid template, e.g. "grid-cols-[40px_1fr_auto] md:grid-cols-[40px_minmax(200px,4fr)_minmax(100px,1fr)_80px]".
     */
    columns: string;
    /** Cells between the song and the actions; shown from the medium breakpoint up. */
    extras?: ReactNode[];
    actions?: ReactNode;
    duration?: number | null;
    className?: string;
    style?: CSSProperties;
    rowProps?: Omit<HTMLAttributes<HTMLDivElement>, "onKeyDown"> & Record<`data-${string}`, unknown>;
    onDoubleClick?: () => void;
    onTouchEnd?: (event: React.TouchEvent<HTMLDivElement>) => void;
}) {
    const showsPause = current && playing;
    const cannotPlay = unplayable !== undefined;
    return (
        <div
            {...rowProps}
            // The play button is the row's one tab stop; a script (the remote) can focus the row, Tab cannot.
            tabIndex={-1}
            data-tv-card
            data-tv-card-index={index}
            onKeyDown={(e) => {
                // Enter on a button inside the row belongs to that button.
                // The Enter that confirms a text composition is not a play.
                if (e.key !== "Enter" || e.nativeEvent.isComposing || e.target !== e.currentTarget || cannotPlay) return;
                e.preventDefault();
                onPlay();
            }}
            // A double press on a control in the row is two presses of that control, never a play.
            onDoubleClick={onDoubleClick && ((e) => startsOnRowBody(e) && onDoubleClick())}
            onTouchEnd={onTouchEnd && ((e) => startsOnRowBody(e) && onTouchEnd(e))}
            style={style}
            title={unplayable}
            className={cn(
                "grid gap-4 py-2 rounded-md hover:bg-white/5 transition-colors group cursor-pointer touch-manipulation",
                "focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2",
                columns,
                current && "bg-white/10",
                cannotPlay && "opacity-60 cursor-not-allowed hover:bg-transparent",
                className,
            )}
        >
            <div className="flex items-center justify-center">
                <button
                    type="button"
                    disabled={cannotPlay}
                    onClick={(e) => {
                        e.stopPropagation();
                        onPlay();
                    }}
                    className="group/play min-h-[44px] min-w-[44px] flex items-center justify-center"
                    aria-label={showsPause ? (playLabels?.pause ?? `pause ${title}`) : (playLabels?.play ?? `play ${title}`)}
                >
                    <span
                        className={cn(
                            // Only a screen that can hover swaps the number for a play icon; a tap would leave it
                            // stuck.
                            "text-sm",
                            !cannotPlay && "can-hover:group-hover:hidden group-focus-visible/play:hidden",
                            current ? "text-brand" : "text-[var(--text-secondary)]",
                        )}
                    >
                        {showsPause ? <Music className="w-4 h-4 text-brand animate-pulse" /> : (trackNumber ?? index + 1)}
                    </span>
                    {/* The icon says what the press does, so it matches the label: pause while the song sounds. */}
                    {cannotPlay ? null : showsPause ? (
                        <Pause className="w-4 h-4 text-white hidden can-hover:group-hover:block group-focus-visible/play:block" />
                    ) : (
                        <Play className="w-4 h-4 text-white hidden can-hover:group-hover:block group-focus-visible/play:block" />
                    )}
                </button>
            </div>

            <div className="flex items-center gap-3 min-w-0">
                {coverUrl !== undefined && (
                    <div className="art w-10 h-10 rounded-md shrink-0">
                        {coverUrl ? (
                            <CachedImage src={coverUrl} alt={title} width={40} height={40} className="object-cover" />
                        ) : (
                            <div className="w-full h-full flex items-center justify-center">
                                <Music className="w-5 h-5 text-[var(--text-muted)]" />
                            </div>
                        )}
                    </div>
                )}
                <div className="min-w-0">
                    <div
                        className={cn(
                            "text-sm font-medium truncate flex items-center gap-2",
                            current ? "text-brand" : "text-white",
                        )}
                    >
                        <span className="truncate">{title}</span>
                        {titleBadge}
                    </div>
                    <div className="text-xs text-[var(--text-secondary)] truncate">{subtitle}</div>
                </div>
            </div>

            {extras?.map((cell, i) => (
                <div key={i} className="hidden md:flex items-center min-w-0 text-sm text-[var(--text-secondary)]">
                    {cell}
                </div>
            ))}

            <div className="flex items-center justify-end gap-2">
                {actions}
                {duration ? (
                    <span className="text-sm text-[var(--text-secondary)] w-12 text-right tabular-nums">
                        {formatTime(duration)}
                    </span>
                ) : null}
            </div>
        </div>
    );
}

/**
 * The column names over a list of `TrackRow`s, from the medium breakpoint up: number, title, `extras` naming the rows'
 * extra cells, then the length. `columns` is the rows' md grid class; `className` takes the rows' padding.
 */
export function TrackListHeader({
    columns,
    extras = [],
    className,
}: {
    columns: string;
    extras?: ReactNode[];
    className?: string;
}) {
    return (
        <div
            className={cn(
                "hidden md:grid gap-4 px-4 py-2 mb-2 text-xs text-[var(--text-muted)] border-b border-white/10",
                columns,
                className,
            )}
        >
            <span className="text-center">#</span>
            <span>Title</span>
            {extras.map((extra, i) =>
                typeof extra === "string" ? <span key={extra}>{extra}</span> : <Fragment key={i}>{extra}</Fragment>,
            )}
            <span className="text-right">Duration</span>
        </div>
    );
}
