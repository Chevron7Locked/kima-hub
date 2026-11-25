import { useState } from "react";
import { Music, ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { cn } from "@/lib/cn";
import { TrackRow } from "@/components/ui/TrackRow";
import { UnavailableAlbum } from "../types";
import { tierColors, tierLabels } from "../constants";

interface UnavailableAlbumsProps {
    unavailable: UnavailableAlbum[];
    currentPreview: string | null;
    onTogglePreview: (albumId: string, artistName: string, trackTitle: string) => void;
    onRetryAll?: () => void;
    isRetrying?: boolean;
}

export function UnavailableAlbums({
    unavailable,
    currentPreview,
    onTogglePreview,
    onRetryAll,
    isRetrying,
}: UnavailableAlbumsProps) {
    const [isExpanded, setIsExpanded] = useState(false);

    if (!unavailable || unavailable.length === 0) {
        return null;
    }

    return (
        <Card>
            <div className="p-4 flex items-center justify-between">
                <button
                    onClick={() => setIsExpanded(!isExpanded)}
                    className="flex items-center gap-2 hover:bg-[var(--bg-hover)] transition-colors rounded-lg flex-1"
                >
                    <Music className="w-5 h-5 text-warning" />
                    <span className="text-sm font-medium text-[var(--text-secondary)]">
                        {unavailable.length} album{unavailable.length !== 1 ? "s" : ""} unavailable
                    </span>
                    {isExpanded ? (
                        <ChevronUp className="w-4 h-4 text-[var(--text-muted)]" />
                    ) : (
                        <ChevronDown className="w-4 h-4 text-[var(--text-muted)]" />
                    )}
                </button>
                {onRetryAll && (
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={(e) => { e.stopPropagation(); onRetryAll(); }}
                        disabled={isRetrying}
                        className="text-warning hover:text-warning hover:bg-warning/10"
                    >
                        {isRetrying ? <GradientSpinner size="sm" /> : <RefreshCw className="w-3 h-3" />}
                        Retry All
                    </Button>
                )}
            </div>
            {isExpanded && (
                <>
                    <div className="px-6 pb-4">
                        <p className="text-sm text-[var(--text-secondary)]">
                            These albums were recommended but couldn&apos;t be found by your indexers.
                            Listen to 30-second previews below!
                        </p>
                    </div>
                    <div>
                        {unavailable.map((album, index) => {
                            const isPreviewPlaying = currentPreview === album.id;
                            const attemptLabel =
                                album.attemptNumber === 0
                                    ? "original recommendation"
                                    : `replacement #${album.attemptNumber}`;

                            return (
                                <TrackRow
                                    key={album.id}
                                    rowProps={{ "data-track-index": index }}
                                    className={cn("px-4", (album.attemptNumber ?? 0) > 0 && "pl-12")}
                                    columns="grid-cols-[40px_1fr_auto] md:grid-cols-[40px_minmax(200px,4fr)_110px_180px]"
                                    index={index}
                                    current={isPreviewPlaying}
                                    playing={isPreviewPlaying}
                                    onPlay={() => onTogglePreview(album.id, album.artist, album.title)}
                                    unplayable={album.previewUrl ? undefined : "no preview available"}
                                    playLabels={{
                                        play: `play a preview of ${album.album}`,
                                        pause: `stop the preview of ${album.album}`,
                                    }}
                                    title={album.album}
                                    subtitle={album.artist}
                                    coverUrl={null}
                                    titleBadge={
                                        album.previewUrl ? (
                                            <span className="shrink-0 text-xs text-warning">30s preview</span>
                                        ) : undefined
                                    }
                                    extras={[
                                        <span
                                            key="tier"
                                            className={cn(
                                                "px-2 py-1 rounded-full text-xs font-medium bg-white/5",
                                                tierColors[album.tier],
                                            )}
                                        >
                                            {tierLabels[album.tier]}
                                        </span>,
                                    ]}
                                    actions={
                                        <span
                                            className={cn(
                                                "px-2 py-1 rounded-full text-xs font-medium whitespace-nowrap",
                                                album.attemptNumber === 0
                                                    ? "bg-warning/20 border border-warning/30 text-warning"
                                                    : "bg-white/10 border border-white/10 text-[var(--text-secondary)]",
                                            )}
                                        >
                                            {attemptLabel}
                                        </span>
                                    }
                                />
                            );
                        })}
                    </div>
                </>
            )}
        </Card>
    );
}
