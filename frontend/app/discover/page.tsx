"use client";

import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { notify } from "@/lib/notify";
import { cn } from "@/lib/cn";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { useCurrentMedia } from "@/lib/audio-context";
import { useDiscoverData } from "@/features/discover/hooks/useDiscoverData";
import { useDiscoverActions } from "@/features/discover/hooks/useDiscoverActions";
import { usePreview } from "@/hooks/usePreview";
import { usePublicConfig } from "@/hooks/useQueries";
import { ACQUIRE_LOCKED } from "@/lib/acquire";
import { DiscoverHero } from "@/features/discover/components/DiscoverHero";
import { DiscoverActionBar } from "@/features/discover/components/DiscoverActionBar";
import { TrackList } from "@/features/discover/components/TrackList";
import { UnavailableAlbums } from "@/features/discover/components/UnavailableAlbums";
import { HowItWorks } from "@/features/discover/components/HowItWorks";
import { useActivityPanelSettings } from "@/lib/activity-panel-settings-context";
import { DiscoverSettingsTab } from "@/components/activity/DiscoverSettingsTab";
import { api } from "@/lib/api";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { Button } from "@/components/ui/Button";
import { plural } from "@/lib/format";
import { leaveActivityPanelSettings, openActivityPanel } from "@/hooks/useActivityPanel";

export default function DiscoverWeeklyPage() {
    // Use split hooks to avoid re-renders from currentTime updates
    const { currentTrack } = useCurrentMedia();
    const { setSettingsContent, settingsOwner } = useActivityPanelSettings();
    const queryClient = useQueryClient();
    const { canAcquire } = usePublicConfig();

    const { playlist, config, setConfig, loading, loadError, reloadData, batchStatus, refreshBatchStatus, setPendingGeneration, markGenerationStart, updateTrackLiked, isGenerating } = useDiscoverData();
    const {
        handleGenerate,
        handleLike,
        handlePlayPlaylist,
        handlePlayTrack,
    } = useDiscoverActions(playlist, reloadData, isGenerating, refreshBatchStatus, setPendingGeneration, markGenerationStart, updateTrackLiked);
    const preview = usePreview();
    const [retryingUnavailable, setRetryingUnavailable] = useState(false);

    const handleRetryUnavailable = async () => {
        setRetryingUnavailable(true);
        try {
            const result = await api.retryUnavailableAlbums();
            if (result.success && result.queued > 0) {
                openActivityPanel("downloads");
                refreshBatchStatus();
                setTimeout(() => reloadData(), 15000);
            } else {
                notify.info("no albums to retry", { message: result.message });
            }
        } catch (error) {
            console.error("Failed to retry unavailable albums:", error);
            if ((error as { status?: number })?.status === 409) {
                notify.error("a discovery batch is already in progress");
            } else {
                notify.error("failed to retry unavailable albums");
            }
        } finally {
            setRetryingUnavailable(false);
        }
    };

    // The settings element handed to the side panel; the refs keep it stable across renders.
    const discoverSettingsRef = useRef<React.ReactNode>(null);
    const settingsOwnerRef = useRef(settingsOwner);
    useLayoutEffect(() => {
        settingsOwnerRef.current = settingsOwner;
    }, [settingsOwner]);

    useEffect(() => {
        const handleBackToActivity = () => {
            leaveActivityPanelSettings();
        };

        const handlePlaylistCleared = async () => {
            setPendingGeneration(false);
            await refreshBatchStatus();
            await reloadData();
        };

        const element = (
            <DiscoverSettingsTab
                config={config}
                onUpdateConfig={setConfig}
                onPlaylistCleared={handlePlaylistCleared}
                onBack={handleBackToActivity}
            />
        );

        discoverSettingsRef.current = element;

        // Auto-set on mount/update only if lyrics isn't active
        if (settingsOwnerRef.current !== "lyrics") {
            setSettingsContent(element, "discover");
        }

        return () => {
            setSettingsContent(null);
        };
    }, [config, setConfig, reloadData, refreshBatchStatus, setPendingGeneration, setSettingsContent]);

    // Handle settings button click - user actively wants discover settings, overrides lyrics
    const handleOpenSettings = () => {
        if (discoverSettingsRef.current) {
            setSettingsContent(discoverSettingsRef.current, "discover");
        }
        openActivityPanel("settings");
    };

    // Handle cancel generation - cancels stuck backend batch and clears frontend state
    const handleCancelGeneration = async () => {
        setPendingGeneration(false);
        queryClient.setQueryData(["discover-batch-status"], {
            active: false,
            status: null,
            batchId: null
        });

        try {
            await api.cancelDiscoverBatch();
        } catch (error) {
            console.error('Backend cancel failed:', error);
        }
    };

    // Map real backend status values to human-readable phase labels
    const getProgressLabel = () => {
        if (!batchStatus?.active) return null;
        if (batchStatus.status === "scanning") {
            return "finding artists…";
        }
        if (batchStatus.status === "downloading") {
            const completed = batchStatus.completed ?? 0;
            const total = batchStatus.total ?? 0;
            return total > 0
                ? `downloading albums (${completed} / ${total})…`
                : "downloading albums…";
        }
        return "working…";
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center min-h-screen">
                <GradientSpinner size="md" />
            </div>
        );
    }

    if (loadError) {
        return (
            <div className="flex flex-col items-center justify-center min-h-screen gap-4">
                <p className="text-sm text-[var(--text-muted)]">Could not load discovery data.</p>
                <Button
                    variant="secondary"
                    onClick={reloadData}
                >
                    <RefreshCw className="w-4 h-4" />
                    Retry
                </Button>
            </div>
        );
    }

    return (
        <div className="min-h-screen">
            <div className="relative">
                <DiscoverHero
                    playlist={playlist}
                    config={config}
                    onOpenSettings={handleOpenSettings}
                />

                <DiscoverActionBar
                    playlist={playlist}
                    onPlayAll={handlePlayPlaylist}
                    isGenerating={isGenerating}
                    onCancelGeneration={handleCancelGeneration}
                />

                <div className="page-shell page-end">
                    {playlist && playlist.tracks.length > 0 ? (
                            <div className="section-stack">
                                <section>
                                    <SectionHeader type="track" title="Playlist" count={plural(playlist?.totalCount || 0, "track")} className="mb-4" />
                                    <TrackList
                                        tracks={playlist.tracks}
                                        currentTrack={currentTrack}
                                        onPlayTrack={handlePlayTrack}
                                        onLike={handleLike}
                                    />
                                </section>

                                <section>
                                    <UnavailableAlbums
                                        unavailable={playlist.unavailable}
                                        currentPreview={preview.previewId}
                                        onTogglePreview={(albumId, artistName, title) =>
                                            preview.toggle(albumId, api.getTrackPreviewStreamUrl(artistName, title))
                                        }
                                        onRetryAll={canAcquire ? handleRetryUnavailable : undefined}
                                        isRetrying={retryingUnavailable}
                                    />
                                </section>

                                <section>
                                    <HowItWorks />
                                </section>
                            </div>
                        ) : (
                            <div className="max-w-3xl pt-8 pb-16">
                                <div className="flex items-center gap-2 mb-4">
                                    <span aria-hidden="true" className={cn("size-2 rounded-full", isGenerating ? "bg-white/30" : "bg-success")} />
                                    <span className="text-xs tabular-nums text-[var(--text-secondary)]">
                                        {isGenerating ? "Generating" : "Ready"}
                                    </span>
                                </div>

                                <h2 className="text-xl font-bold tracking-tight text-white mb-3">
                                    This week&apos;s playlist
                                </h2>

                                <p className="max-w-[60ch] text-sm text-[var(--text-muted)] mb-8 leading-relaxed">
                                    Kima finds artists similar to ones you already love, picks a representative track
                                    from each, then builds your weekly playlist.
                                </p>

                                {/* What building it does, including the downloads, shown before it starts. */}
                                <dl className="grid grid-cols-1 sm:grid-cols-3 gap-x-8 gap-y-5 border-t border-white/10 pt-5 mb-10">
                                    <div>
                                        <dt className="text-xs font-semibold text-white mb-1">Finds</dt>
                                        <dd className="text-xs text-[var(--text-secondary)] leading-snug">Artists similar to the ones you play, from close matches to wild cards</dd>
                                    </div>
                                    <div>
                                        <dt className="text-xs font-semibold text-white mb-1">Downloads</dt>
                                        <dd className="text-xs text-[var(--text-secondary)] leading-snug">Whole albums through Lidarr or Soulseek, kept apart from your library</dd>
                                    </div>
                                    <div>
                                        <dt className="text-xs font-semibold text-white mb-1">Cleans up</dt>
                                        <dd className="text-xs text-[var(--text-secondary)] leading-snug">Unliked albums are removed at the end of the week; like a song to keep its album</dd>
                                    </div>
                                </dl>

                                {canAcquire ? (
                                    <Button
                                        variant="primary"
                                        size="lg"
                                        onClick={handleGenerate}
                                        disabled={isGenerating}
                                        aria-label={isGenerating ? "playlist generation in progress" : "build this week's playlist"}
                                    >
                                        {isGenerating ? (
                                            <>
                                                <GradientSpinner size="sm" />
                                                {getProgressLabel()}
                                            </>
                                        ) : (
                                            <>
                                                <RefreshCw className="w-4 h-4" />
                                                build this week&apos;s playlist
                                            </>
                                        )}
                                    </Button>
                                ) : (
                                    <p className="text-sm text-[var(--text-muted)]">
                                        building this playlist downloads albums: {ACQUIRE_LOCKED}.
                                    </p>
                                )}
                            </div>
                        )}
                </div>
            </div>
        </div>
    );
}
