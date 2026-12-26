"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/format";

/** Ignore the synthesized mouse/click events that follow a touch gesture this soon after it. */
const GESTURE_DEDUPE_MS = 500;

interface SeekSliderProps {
    /** Current progress percentage (0-100) */
    progress: number;
    /** Duration in seconds */
    duration: number;
    /** Callback when seeking to a new position */
    onSeek: (time: number) => void;
    /** Whether the slider has media loaded */
    hasMedia: boolean;
    /** Custom class name for the container */
    className?: string;
    /** Whether to show the drag handle on hover/drag */
    showHandle?: boolean;
    /** The desktop bar's look, the full-screen player's, or the mini player's 2 px card edge. */
    variant?: "default" | "overlay" | "mini";
}

export function SeekSlider({
    progress,
    duration,
    onSeek,
    hasMedia,
    className,
    showHandle = true,
    variant = "default",
}: SeekSliderProps) {
    const [isDragging, setIsDragging] = useState(false);
    const [previewProgress, setPreviewProgress] = useState<number | null>(null);
    // The handlers read these synchronously: a touchmove or touchend can arrive before React commits the
    // touchstart's state update, and a fast tap/drag must not be skipped for it.
    const draggingRef = useRef(false);
    const previewRef = useRef<number | null>(null);
    const lastTouchAtRef = useRef(0);
    const lastMouseSeekAtRef = useRef(0);
    const cleanupMouseListenersRef = useRef<(() => void) | null>(null);
    const sliderRef = useRef<HTMLDivElement>(null);
    const touchIdentifierRef = useRef<number | null>(null);

    const calculateProgress = useCallback((clientX: number): number => {
        if (!sliderRef.current) return 0;
        const rect = sliderRef.current.getBoundingClientRect();
        const x = clientX - rect.left;
        const percentage = Math.max(0, Math.min(100, (x / rect.width) * 100));
        return percentage;
    }, []);

    const showPreview = useCallback((value: number | null) => {
        previewRef.current = value;
        setPreviewProgress(value);
    }, []);

    const stopDragging = useCallback(() => {
        cleanupMouseListenersRef.current?.();
        draggingRef.current = false;
        setIsDragging(false);
        showPreview(null);
        touchIdentifierRef.current = null;
    }, [showPreview]);

    const handleTouchStart = useCallback(
        (e: React.TouchEvent<HTMLDivElement>) => {
            // Store the touch identifier to track this specific touch
            const touch = e.touches[0];
            if (!touch) return;
            touchIdentifierRef.current = touch.identifier;
            lastTouchAtRef.current = Date.now();

            draggingRef.current = true;
            setIsDragging(true);
            showPreview(calculateProgress(touch.clientX));

            // touch-action: none stops the browser scrolling; only keep parents from seeing the gesture.
            e.stopPropagation();
        },
        [calculateProgress, showPreview]
    );

    const handleTouchMove = useCallback(
        (e: React.TouchEvent<HTMLDivElement>) => {
            if (!draggingRef.current) return;

            const touch = Array.from(e.touches).find(
                (t) => t.identifier === touchIdentifierRef.current
            );

            if (!touch) return;

            showPreview(calculateProgress(touch.clientX));

            // touch-action: none stops the browser scrolling; only keep parents from seeing the gesture.
            e.stopPropagation();
        },
        [calculateProgress, showPreview]
    );

    const handleTouchEnd = useCallback(
        (e: React.TouchEvent<HTMLDivElement>) => {
            lastTouchAtRef.current = Date.now();
            if (!draggingRef.current) return;

            const stillDown = Array.from(e.touches).some(
                (t) => t.identifier === touchIdentifierRef.current
            );

            if (stillDown) return;

            // The release position is the final word; the preview state may lag behind it.
            const ended = Array.from(e.changedTouches).find(
                (t) => t.identifier === touchIdentifierRef.current
            );
            const progress = ended ? calculateProgress(ended.clientX) : previewRef.current;
            if (progress !== null) {
                onSeek((progress / 100) * duration);
            }

            stopDragging();

            // Stop propagation to prevent parent swipe handlers
            e.stopPropagation();
        },
        [calculateProgress, duration, onSeek, stopDragging]
    );

    const handleTouchCancel = useCallback(
        (e: React.TouchEvent<HTMLDivElement>) => {
            lastTouchAtRef.current = Date.now();
            if (draggingRef.current) stopDragging();
            e.stopPropagation();
        },
        [stopDragging]
    );

    const handleMouseDown = useCallback(
        (e: React.MouseEvent<HTMLDivElement>) => {
            // A touch's synthesized mouse events land after touchend; the touch handlers already sought.
            if (Date.now() - lastTouchAtRef.current < GESTURE_DEDUPE_MS) return;
            draggingRef.current = true;
            setIsDragging(true);
            showPreview(calculateProgress(e.clientX));
            // Listen at once, not in an effect after a render: a click released before the commit still lands.
            cleanupMouseListenersRef.current?.();
            const onMove = (ev: MouseEvent) => {
                if (draggingRef.current) showPreview(calculateProgress(ev.clientX));
            };
            const onUp = (ev: MouseEvent) => {
                if (draggingRef.current) {
                    const progress = calculateProgress(ev.clientX);
                    lastMouseSeekAtRef.current = Date.now();
                    onSeek((progress / 100) * duration);
                    stopDragging();
                } else {
                    cleanup();
                }
            };
            const cleanup = () => {
                window.removeEventListener("mousemove", onMove);
                window.removeEventListener("mouseup", onUp);
                if (cleanupMouseListenersRef.current === cleanup) cleanupMouseListenersRef.current = null;
            };
            cleanupMouseListenersRef.current = cleanup;
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
        },
        [calculateProgress, duration, onSeek, showPreview, stopDragging]
    );

    const handleClick = useCallback(
        (e: React.MouseEvent<HTMLDivElement>) => {
            // A touch or mouse drag already sought on release; the click that follows is the same gesture.
            if (
                Date.now() - lastTouchAtRef.current < GESTURE_DEDUPE_MS ||
                Date.now() - lastMouseSeekAtRef.current < GESTURE_DEDUPE_MS
            ) {
                return;
            }
            const newProgress = calculateProgress(e.clientX);
            const newTime = (newProgress / 100) * duration;
            onSeek(newTime);
        },
        [calculateProgress, duration, onSeek]
    );

    useEffect(() => {
        return () => cleanupMouseListenersRef.current?.();
    }, []);

    const displayProgress =
        previewProgress !== null ? previewProgress : progress;

    // Keys move the song like the audio element's own slider: arrows by 5 s, page keys by 30 s, Home and End to
    // either end. The event stops here so the player's arrow shortcuts don't move it a second time.
    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent<HTMLDivElement>) => {
            if (!hasMedia || duration <= 0) return;
            const now = (progress / 100) * duration;
            const step: Record<string, number> = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5, PageUp: 30, PageDown: -30 };
            let target: number | null = null;
            if (e.key in step) target = now + step[e.key];
            else if (e.key === "Home") target = 0;
            else if (e.key === "End") target = duration;
            if (target === null) return;
            e.preventDefault();
            e.stopPropagation();
            onSeek(Math.max(0, Math.min(duration, target)));
        },
        [hasMedia, duration, progress, onSeek]
    );

    const getTooltipText = () => {
        if (!hasMedia) return undefined;
        return isDragging ? "release to seek" : "click or drag to seek";
    };

    const getVariantStyles = () => {
        switch (variant) {
            case "overlay":
                return {
                    container: "h-1",
                    hitArea: "before:-inset-y-5",
                    track: "bg-white/20",
                    progress: hasMedia
                        ? "bg-gradient-to-r from-brand to-brand-dark"
                        : "bg-white/40",
                    drag: "h-2",
                    focus: "focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-offset-4 focus-visible:ring-offset-black",
                };
            // The mini bar sits at the card's top edge under overflow-hidden, so its target grows only downward,
            // to the card body's content, and its focus ring draws inside the bar: anything above it is clipped.
            case "mini":
                return {
                    container: "h-[2px] z-10",
                    hitArea: "before:top-0 before:-bottom-3 landscape-short:before:-bottom-1",
                    track: "bg-white/10",
                    progress: "bg-brand",
                    drag: "",
                    focus: "focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-inset",
                };
            default:
                return {
                    container: "h-1",
                    hitArea: "before:-inset-y-1.5",
                    track: "bg-white/[0.15]",
                    progress: hasMedia ? "bg-brand" : "bg-gray-600",
                    drag: "h-2",
                    focus: "focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-offset-4 focus-visible:ring-offset-black",
                };
        }
    };

    const styles = getVariantStyles();

    return (
        <div
            ref={sliderRef}
            className={cn(
                // The visible bar is 4px tall (2 px in the mini card); a pseudo-element raises the touch target:
                // thumb-sized in the full-screen player, 16px in the compact bar stopping at the transport rows,
                // and downward only in the mini card, whose overflow-hidden clips anything above the bar.
                "relative rounded-full transition-all outline-none touch-none select-none",
                "before:absolute before:inset-x-0 before:content-['']",
                styles.hitArea,
                styles.focus,
                styles.container,
                styles.track,
                hasMedia ? "cursor-pointer group" : "cursor-not-allowed",
                isDragging && styles.drag, // Expand when dragging
                className
            )}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchCancel}
            onMouseDown={handleMouseDown}
            onClick={handleClick}
            onKeyDown={handleKeyDown}
            title={getTooltipText()}
            role="slider"
            tabIndex={hasMedia ? 0 : -1}
            aria-label="seek"
            aria-disabled={!hasMedia || undefined}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round((displayProgress / 100) * duration)}
            aria-valuetext={`${formatTime((displayProgress / 100) * duration)} of ${formatTime(duration)}`}
        >
            <div
                className={cn(
                    "h-full rounded-full relative",
                    !isDragging && "transition-[width] duration-150",
                    styles.progress
                )}
                style={{ width: `${displayProgress}%` }}
            >
                {showHandle && hasMedia && (
                    <div
                        className={cn(
                            "absolute right-0 top-1/2 -translate-y-1/2 w-3 h-3 bg-brand rounded-full transition-opacity ",
                            isDragging
                                ? "opacity-100 scale-125"
                                : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                        )}
                    />
                )}
            </div>

            {/* The mini card's overflow-hidden would clip the bubble; the moving fill is its preview. */}
            {isDragging && variant !== "mini" && (
                <div className="absolute -top-8 left-1/2 -translate-x-1/2 bg-black/80 text-white text-xs px-2 py-1 rounded pointer-events-none whitespace-nowrap">
                    {Math.floor((displayProgress / 100) * duration)}s
                </div>
            )}
        </div>
    );
}
