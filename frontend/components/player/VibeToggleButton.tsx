"use client";

import { AudioWaveform } from "lucide-react";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { useActiveOperation } from "@/lib/audio-state-context";
import { useFeatures } from "@/lib/features-context";
import { useVibeToggle } from "@/hooks/useVibeToggle";
import { cn } from "@/lib/cn";

interface VibeToggleButtonProps {
    /** True when there is no music track to match against. */
    unavailable: boolean;
    /** Hide instead of disabling while unavailable. */
    hideWhenUnavailable?: boolean;
    className: string;
    iconClassName: string;
    idleClassName: string;
    activeClassName: string;
}

/** Starts or stops "match this vibe"; renders nothing unless embeddings are enabled. */
export function VibeToggleButton({
    unavailable,
    hideWhenUnavailable = false,
    className,
    iconClassName,
    idleClassName,
    activeClassName,
}: VibeToggleButtonProps) {
    const activeOperation = useActiveOperation();
    const { vibeEmbeddings, loading } = useFeatures();
    const { handleVibeToggle, isVibeLoading } = useVibeToggle();

    if (loading || !vibeEmbeddings || (unavailable && hideWhenUnavailable)) return null;

    const active = activeOperation.type !== "idle";

    return (
        <button
            onClick={handleVibeToggle}
            disabled={unavailable || isVibeLoading}
            className={cn(
                className,
                unavailable
                    ? "text-[var(--text-muted)] cursor-not-allowed"
                    : active
                      ? activeClassName
                      : idleClassName,
            )}
            aria-label={active ? "turn off vibe mode" : "match this vibe"}
            aria-pressed={active}
            title={active ? "turn off vibe mode" : "match this vibe - find similar sounding tracks"}
        >
            {isVibeLoading ? (
                <GradientSpinner size="sm" className={iconClassName} />
            ) : (
                <AudioWaveform className={iconClassName} />
            )}
        </button>
    );
}
