"use client";

import { X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { PlayDisc } from "@/components/ui/MediaActionBar";
import { useSourcePlay } from "@/hooks/useSourcePlay";
import { queueSource } from "@/lib/queue-source";
import type { DiscoverPlaylist } from "../types";
import type { CancelState } from "../hooks/useCancelDiscoverGeneration";

const CANCEL_LABEL: Record<CancelState, string> = {
    idle: "cancel",
    cancelling: "cancelling…",
    failed: "couldn't cancel, try again",
};

interface DiscoverActionBarProps {
    playlist: DiscoverPlaylist | null;
    onPlayAll: () => void;
    isGenerating: boolean;
    onCancelGeneration?: () => void;
    cancelState?: CancelState;
}

export function DiscoverActionBar({
    playlist,
    onPlayAll,
    isGenerating,
    onCancelGeneration,
    cancelState = "idle",
}: DiscoverActionBarProps) {
    // Current only while the loaded queue came from this playlist's play button.
    const play = useSourcePlay(queueSource.discover, onPlayAll, "play discover weekly");
    const canPlay = !!playlist && playlist.tracks.length > 0;
    const canCancel = isGenerating && !!onCancelGeneration;
    if (!canPlay && !canCancel) return null;

    return (
        <div className="page-shell pb-6 flex items-center gap-3">
            {canPlay && (
                <PlayDisc
                    showPause={play.showPause}
                    onClick={play.onPress}
                    disabled={isGenerating}
                    label={play.label}
                />
            )}

            {canCancel && (
                <Button
                    variant="secondary"
                    onClick={onCancelGeneration}
                    disabled={cancelState === "cancelling"}
                    className="h-12"
                >
                    <X className="w-4 h-4" />
                    {CANCEL_LABEL[cancelState]}
                </Button>
            )}
        </div>
    );
}
