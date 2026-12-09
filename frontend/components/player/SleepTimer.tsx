"use client";

import { useState, useRef } from "react";
import { Timer } from "lucide-react";
import { cn } from "@/lib/cn";
import { useSleepTimer } from "@/hooks/useSleepTimer";
import { plural } from "@/lib/format";
import { useDialog } from "@/hooks/useDialog";

const PRESETS = [15, 30, 45, 60, 90, 120] as const;

function formatPreset(mins: number): string {
    if (mins >= 60) return plural(mins / 60, "hour");
    return `${mins} minutes`;
}

export function SleepTimer() {
    const { isActive, remainingSeconds, displayRemaining, setTimer, clearTimer } = useSleepTimer();
    const [isOpen, setIsOpen] = useState(false);
    const [customMinutes, setCustomMinutes] = useState("");
    const popoverRef = useRef<HTMLDivElement>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);

    // A popover dialog: Escape (marked used) or a press outside closes it, and the focus goes back to its button.
    useDialog(popoverRef, isOpen, () => setIsOpen(false), { anchorRef: buttonRef });

    const handlePreset = (minutes: number) => {
        setTimer(minutes);
        setIsOpen(false);
    };

    const handleCustom = () => {
        const mins = parseInt(customMinutes);
        if (mins > 0 && mins <= 480) {
            setTimer(mins);
            setCustomMinutes("");
            setIsOpen(false);
        }
    };

    return (
        <div className="relative">
            <button
                ref={buttonRef}
                onClick={() => setIsOpen(!isOpen)}
                className={cn(
                    "flex h-9 min-w-9 items-center justify-center gap-1 rounded-full px-2 transition-colors duration-200 hover:bg-white/[0.06]",
                    isActive
                        ? "text-brand hover:text-brand-hover"
                        : "text-[var(--text-secondary)] hover:text-white"
                )}
                aria-label={isActive ? `sleep timer: ${displayRemaining} remaining` : "sleep timer"}
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                title={isActive ? `Sleep timer: ${displayRemaining} remaining`.toLowerCase() : "sleep timer"}
            >
                <Timer className="w-4 h-4" />
                {isActive && remainingSeconds !== null && (
                    <span className="text-micro tabular-nums font-medium text-brand">
                        {displayRemaining}
                    </span>
                )}
            </button>

            {isOpen && (
                <div
                    ref={popoverRef}
                    role="dialog"
                    aria-label="sleep timer options"
                    className="animate-panel-up absolute bottom-full left-1/2 -translate-x-1/2 mb-2 w-48 bg-[var(--bg-hover)] border border-white/10 rounded-lg overflow-hidden z-(--z-dropdown)">
                    <div className="px-3 py-2 border-b border-white/[0.06]">
                        <span className="text-xs text-[var(--text-secondary)] font-medium">Sleep Timer</span>
                    </div>

                    <div className="p-1.5">
                        {PRESETS.map((mins) => (
                            <button
                                key={mins}
                                onClick={() => handlePreset(mins)}
                                className="w-full text-left px-3 py-1.5 rounded text-sm transition-colors text-[var(--text-primary)] hover:bg-white/[0.06] hover:text-white"
                            >
                                {formatPreset(mins)}
                            </button>
                        ))}
                    </div>

                    <div className="px-3 py-2 border-t border-white/[0.06]">
                        <div className="flex items-center gap-2">
                            <input
                                type="number"
                                value={customMinutes}
                                onChange={(e) => setCustomMinutes(e.target.value)}
                                onKeyDown={(e) => e.key === "Enter" && handleCustom()}
                                placeholder="custom"
                                min={1}
                                max={480}
                                step={1}
                                aria-label="custom minutes"
                                className="flex-1 bg-white/[0.06] border border-white/10 rounded px-2 py-1 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-brand/50 w-0"
                            />
                            <span className="text-xs text-[var(--text-muted)]">min</span>
                        </div>
                    </div>

                    {isActive && (
                        <div className="px-3 py-2 border-t border-white/[0.06]">
                            <button
                                onClick={() => {
                                    clearTimer();
                                    setIsOpen(false);
                                }}
                                className="w-full text-center text-sm text-danger-light hover:brightness-125 py-1 transition-colors"
                            >
                                Cancel Timer
                            </button>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
