"use client";

import { pathFor } from "@/lib/paths";
import { useState, useMemo } from "react";
import { TrackRow } from "@/components/ui/TrackRow";
import { Button } from "@/components/ui/Button";
import { MediaActionButton, PlayDisc } from "@/components/ui/MediaActionBar";
import { useParams, useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { useCurrentMedia, useAudioPlayback, useAudioControls } from "@/lib/audio-context";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { Music, Shuffle, Save, ListPlus } from "lucide-react";
import { plural } from "@/lib/format";
import { shuffleArray } from "@/lib/shuffle";
import { notify } from "@/lib/notify";
import { announcePlaylistEvent } from "@/lib/playlist-events";
import { useMixQuery } from "@/hooks/useQueries";
import { useDoubleTapList } from "@/hooks/useDoubleTap";
import { usePlayRow } from "@/hooks/usePlayRow";
import { CoverArt } from "@/components/cards/MediaCard";
import { PageMessage } from "@/components/ui/PageMessage";
import { heroTitle, MetaLine } from "@/components/ui/MediaHero";
import { cn } from "@/lib/cn";
import { EmptyState } from "@/components/ui/EmptyState";
import { shownTitle } from "@/lib/track-title";
import { queueSource, useQueueFrom } from "@/lib/queue-source";

interface MixTrack {
    id: string;
    title: string;
    displayTitle?: string | null;
    duration: number;
    albumId: string;
    album: {
        title: string;
        coverUrl?: string;
        artist: {
            id: string;
            name: string;
        };
    };
}

export default function MixPage() {
    const params = useParams();
    const router = useRouter();
    const mixId = params.id as string;
    // Use split hooks to avoid re-renders from currentTime updates
    const { currentTrack } = useCurrentMedia();
    const { isPlaying } = useAudioPlayback();
    const { playTracks, addToQueue } = useAudioControls();
    const { playRow, playLabel } = usePlayRow();

    const { data: mix, isLoading, error, refetch } = useMixQuery(mixId);
    const [isSaving, setIsSaving] = useState(false);

    const mixTracks = mix?.tracks;
    const totalDuration = useMemo(() => {
        if (!mixTracks) return 0;
        return mixTracks.reduce((sum: number, track: MixTrack) => sum + (track.duration || 0), 0);
    }, [mixTracks]);

    const formatTotalDuration = (seconds: number) => {
        const total = Math.max(1, Math.round(seconds / 60));
        const hours = Math.floor(total / 60);
        const mins = total % 60;
        if (hours === 0) return `${mins} min`;
        return mins === 0 ? `${hours} hr` : `${hours} hr ${mins} min`;
    };

    // The loaded queue came from this mix's play button, sounding or paused, not merely a song of the mix.
    const source = queueSource.mix(mixId);
    const isThisMixCurrent = useQueueFrom(source);

    const formatTracksForPlayback = (tracks: MixTrack[]) => {
        return tracks.map((track) => ({
            id: track.id,
            title: track.title,
            displayTitle: track.displayTitle,
            artist: {
                name: track.album.artist.name,
                id: track.album.artist.id,
            },
            album: {
                title: track.album.title,
                coverArt: track.album.coverUrl,
                id: track.albumId,
            },
            duration: track.duration,
        }));
    };

    const handlePlayMix = () => {
        if (!mix?.tracks || mix.tracks.length === 0) return;

        // This mix pauses or resumes where it is; otherwise the button starts it.
        playRow(isThisMixCurrent, () => playTracks(formatTracksForPlayback(mix.tracks), 0, { source }));
    };

    const handlePlayTrack = (index: number, gesture: "press" | "double" = "press") => {
        if (!mix?.tracks || mix.tracks.length === 0) return;
        // The song that is current pauses or resumes; any other starts the mix from it.
        playRow(currentTrack?.id === mix.tracks[index]?.id, () =>
            playTracks(formatTracksForPlayback(mix.tracks), index, { source }), gesture
        );
    };

    const handleRowTouchEnd = useDoubleTapList((index) => handlePlayTrack(index, "double"));

    const handleShuffle = () => {
        if (!mix?.tracks) return;
        const tracks = formatTracksForPlayback(mix.tracks);
        const shuffled = shuffleArray(tracks);
        playTracks(shuffled, 0, { source });
    };

    const handleAddToQueue = (track: MixTrack) => addToQueue(formatTracksForPlayback([track])[0]);

    const handleSaveAsPlaylist = async () => {
        if (!mix) return;

        setIsSaving(true);
        try {
            const result = await api.saveMixAsPlaylist(mixId);
            announcePlaylistEvent("playlist-created");
            setTimeout(() => {
                router.push(pathFor("/playlist", result.id));
            }, 1000);
        } catch (error: unknown) {
            console.error("Failed to save mix as playlist:", error);
            const err = error as { status?: number; data?: { playlistId?: string } };
            if (err?.status === 409) {
                notify.info("you've already saved this mix as a playlist.");
                const existingId = err?.data?.playlistId;
                if (existingId) {
                    setTimeout(() => {
                        router.push(pathFor("/playlist", existingId));
                    }, 1000);
                }
            } else {
                notify.error("failed to save mix as playlist", {
                    message: error instanceof Error ? error.message : undefined,
                });
            }
        } finally {
            setIsSaving(false);
        }
    };

    if (isLoading) {
        return (
            <div className="flex items-center justify-center min-h-screen">
                <GradientSpinner size="md" />
            </div>
        );
    }

    if (!mix) {
        // Only a 404 means the mix is gone (a rebuild makes new mixes); anything else is a failed request.
        return (error as { status?: number } | null)?.status === 404 ? (
            <PageMessage
                title="Mix not found"
                description="This mix no longer exists. Rebuilding mixes replaces them with new ones."
                action={{ label: "Home", href: "/" }}
            />
        ) : (
            <PageMessage
                title="Couldn't load this mix"
                description="The server didn't answer. Try again in a moment."
                action={{ label: "Try again", onClick: () => void refetch() }}
            />
        );
    }

    return (
        <div className="min-h-screen">
            <div
                className="relative pt-16 pb-4 page-shell"
                // A mix with no colour of its own sits on the page's plain sheet.
                style={mix.color ? { background: `${mix.color}, linear-gradient(to bottom, transparent, #1a1a1a)` } : undefined}
            >
                <div className="flex items-end gap-6">
                        <div className="art flex items-center justify-center w-[140px] h-[140px] md:w-[192px] md:h-[192px] shrink-0">
                            <CoverArt
                                key={mix.id}
                                imageUrl={(mix.coverUrls ?? []).map((url: string) => api.getCoverArtUrl(url, 300))}
                                title=""
                                sizes="192px"
                                FallbackIcon={Music}
                            />
                        </div>

                        <div className="flex-1 min-w-0 pb-1">
                            <h1 className={cn(heroTitle, "mb-2")}>
                                {mix.name}
                            </h1>
                            {mix.description && (
                                <p className="text-sm text-[var(--text-secondary)] mb-2 line-clamp-2">
                                    {mix.description}
                                </p>
                            )}
                            <div className="flex flex-wrap items-center gap-1 text-sm tabular-nums text-[var(--text-secondary)]">
                                <MetaLine
                                    items={[
                                        <span key="songs">{plural(mix.trackCount || mix.tracks?.length || 0, "song")}</span>,
                                        totalDuration > 0 && <span>{formatTotalDuration(totalDuration)}</span>,
                                    ]}
                                />
                            </div>
                    </div>
                </div>
                <div className="mt-6 flex flex-wrap items-center gap-3">
                    {mix.tracks && mix.tracks.length > 0 && (
                        <PlayDisc
                            showPause={isThisMixCurrent && isPlaying}
                            onClick={handlePlayMix}
                            label={playLabel(isThisMixCurrent, `play ${mix.name}`, mix.name)}
                        />
                    )}

                    {mix.tracks && mix.tracks.length > 1 && (
                        <MediaActionButton
                            icon={<Shuffle className="w-5 h-5" />}
                            label={`shuffle play ${mix.name}`}
                            onClick={handleShuffle}
                        />
                    )}

                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={handleSaveAsPlaylist}
                        disabled={isSaving}
                        aria-label={isSaving ? "saving as a playlist" : "save as playlist"}
                    >
                        <Save className="w-4 h-4" />
                        <span className="hidden sm:inline">
                            {isSaving ? "saving" : "save as playlist"}
                        </span>
                    </Button>
                </div>
            </div>

            <div className="page-shell page-end">
                {mix.tracks && mix.tracks.length > 0 ? (
                    <div className="w-full">
                        <div className="hidden md:grid grid-cols-[40px_minmax(200px,4fr)_minmax(100px,1fr)_80px] gap-4 px-4 py-2 text-xs text-[var(--text-secondary)] border-b border-white/10 mb-2">
                            <span className="text-center">#</span>
                            <span>Title</span>
                            <span>Album</span>
                            <span className="text-right">Duration</span>
                        </div>

                        <div>
                            {mix.tracks.map((track: MixTrack, index: number) => {
                                const isCurrentlyPlaying = currentTrack?.id === track.id;
                                return (
                                    <TrackRow
                                        key={track.id}
                                        rowProps={{ "data-track-index": index }}
                                        onDoubleClick={() => handlePlayTrack(index, "double")}
                                        onTouchEnd={handleRowTouchEnd}
                                        className="px-4"
                                        columns="grid-cols-[40px_1fr_auto] md:grid-cols-[40px_minmax(200px,4fr)_minmax(100px,1fr)_80px]"
                                        index={index}
                                        current={isCurrentlyPlaying}
                                        playing={isPlaying}
                                        onPlay={() => handlePlayTrack(index)}
                                        title={shownTitle(track)}
                                        subtitle={track.album.artist.name}
                                        coverUrl={track.album?.coverUrl ? api.getCoverArtUrl(track.album.coverUrl, 100) : null}
                                        extras={[<span key="album" className="truncate">{track.album.title}</span>]}
                                        duration={track.duration}
                                        actions={
                                            <button
                                                className="min-h-[44px] min-w-[44px] rounded-full opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-white/10 text-[var(--text-secondary)] hover:text-white transition-all flex items-center justify-center touch-reveal"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleAddToQueue(track);
                                                }}
                                                aria-label={`add ${shownTitle(track)} to queue`}
                                            >
                                                <ListPlus className="w-4 h-4" />
                                            </button>
                                        }
                                    />
                                );
                            })}
                        </div>
                    </div>
                ) : (
                    <EmptyState
                        icon={<Music className="w-12 h-12" />}
                        title="No tracks"
                        description="This mix is empty"
                        action={{ label: "Back to Mixes", onClick: () => router.push("/"), variant: "secondary" }}
                    />
                )}
            </div>
        </div>
    );
}
