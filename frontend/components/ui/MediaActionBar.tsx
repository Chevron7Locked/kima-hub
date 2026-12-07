"use client";

import { memo, type MouseEvent, type ReactNode } from "react";
import { Play, Pause, Shuffle, Download } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/Button";

interface MediaActionBarProps {
    /** The play disc hides when there is nothing to play (an unowned album). */
    showPlay?: boolean;
    showPause: boolean;
    /** The play disc's name: what pressing it does. */
    playLabel?: string;
    onPlayPause: () => void;
    onShuffle?: () => void;
    /** Extra buttons, in order: MediaActionButton icons and a MediaDownloadButton. */
    children?: ReactNode;
}

/** The brand play/pause disc; one place the disc shape and glyph live. */
export const PlayDisc = memo(function PlayDisc({
    showPause,
    onClick,
    disabled,
    label,
    tooltip = true,
}: {
    showPause: boolean;
    onClick: (event: MouseEvent<HTMLButtonElement>) => void;
    disabled?: boolean;
    label?: string;
    /** Whether the label also shows as a tooltip. The action bar's disc has none, as before, so its bare "pause" never
     *  matches the player's pause button by title. */
    tooltip?: boolean;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            aria-label={label ?? (showPause ? "pause" : "play all")}
            title={tooltip ? label : undefined}
            className="flex size-12 shrink-0 items-center justify-center rounded-full bg-brand outline-none transition-all focus-visible:ring-2 focus-visible:ring-white/80 hover:scale-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
        >
            {showPause ? (
                <Pause className="w-5 h-5 fill-current text-[var(--color-on-brand)]" />
            ) : (
                <Play className="w-5 h-5 fill-current text-[var(--color-on-brand)] ml-0.5" />
            )}
        </button>
    );
});

/** The play disc + shuffle row under a hero. */
export const MediaActionBar = memo(function MediaActionBar({
    showPlay = true,
    showPause,
    playLabel,
    onPlayPause,
    onShuffle,
    children,
}: MediaActionBarProps) {
    return (
        <div className="flex flex-wrap items-center gap-3">
            {showPlay && (
                <PlayDisc showPause={showPause} onClick={onPlayPause} label={playLabel} tooltip={false} />
            )}

            {showPlay && onShuffle && (
                <MediaActionButton
                    icon={<Shuffle className="w-5 h-5" />}
                    label="shuffle play"
                    onClick={onShuffle}
                />
            )}

            {children}
        </div>
    );
});

interface MediaActionButtonProps {
    icon: ReactNode;
    label: string;
    onClick: () => void;
    disabled?: boolean;
    /** Lit in brand amber: a toggle that is on, or a popover that is open. */
    active?: boolean;
    /** For a toggle named by what it is, not what pressing does. */
    pressed?: boolean;
}

/** A secondary icon button beside the play disc. */
export const MediaActionButton = memo(function MediaActionButton({
    icon,
    label,
    onClick,
    disabled,
    active,
    pressed,
}: MediaActionButtonProps) {
    return (
        <button
            type="button"
            onClick={onClick}
            title={label.toLowerCase()}
            aria-label={label}
            aria-pressed={pressed}
            disabled={disabled}
            className={cn(
                "flex size-10 shrink-0 items-center justify-center rounded-full transition-colors duration-200 hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent",
                active ? "text-brand hover:text-brand-light" : "text-[var(--text-secondary)] hover:text-white",
            )}
        >
            {icon}
        </button>
    );
});

/** The download button on a media page's action bar; `label` says what it downloads ("download", "download all"). */
export const MediaDownloadButton = memo(function MediaDownloadButton({
    label,
    pending,
    onClick,
}: {
    label: string;
    pending: boolean;
    onClick: () => void;
}) {
    return (
        <Button variant="secondary" onClick={onClick} disabled={pending}>
            <Download className="w-4 h-4" />
            {pending ? "downloading..." : label}
        </Button>
    );
});
