"use client";

import { pathFor } from "@/lib/paths";
import { cn } from "@/lib/cn";
import { useState, useEffect, useRef } from "react";
import { formatHoursMinutes, plural } from "@/lib/format";
import { useParams, useRouter } from "next/navigation";
import {
    ArrowLeft,
    Download,
    ExternalLink,
    Music2,
    Volume2,
    VolumeX,
} from "lucide-react";
import { api } from "@/lib/api";
import { usePreview } from "@/hooks/usePreview";
import { DOUBLE_CLICK_MS } from "@/hooks/useDoubleTap";
import { notify } from "@/lib/notify";
import { previewLabels } from "@/lib/preview-labels";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import { PageMessage } from "@/components/ui/PageMessage";
import { EmptyState } from "@/components/ui/EmptyState";
import { useVolumeState } from "@/lib/audio-state-context";
import { useAudioControls } from "@/lib/audio-controls-context";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { Button } from "@/components/ui/Button";
import { CachedImage } from "@/components/ui/CachedImage";
import { heroTitle, MetaLine } from "@/components/ui/MediaHero";
import { TrackListHeader, TrackRow } from "@/components/ui/TrackRow";
import { DeezerIcon } from "@/features/home/components/DeezerIcon";

interface DeezerTrack {
    deezerId: string;
    title: string;
    artist: string;
    artistId: string;
    album: string;
    albumId: string;
    durationMs: number;
    previewUrl: string | null;
    coverUrl: string | null;
}

interface DeezerPlaylistFull {
    id: string;
    title: string;
    description: string | null;
    creator: string;
    imageUrl: string | null;
    trackCount: number;
    tracks: DeezerTrack[];
    isPublic: boolean;
    source: string;
    url: string;
}

export default function DeezerPlaylistDetailPage() {
    const params = useParams();
    const router = useRouter();
    const playlistId = params.id as string;

    const [playlist, setPlaylist] = useState<DeezerPlaylistFull | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const { isMuted } = useVolumeState();
    const { toggleMute } = useAudioControls();
    const preview = usePreview();
    const previewingId = preview.previewId;

    useEffect(() => {
        async function fetchPlaylist() {
            setIsLoading(true);
            setError(null);
            try {
                const data = await api.get<DeezerPlaylistFull>(
                    pathFor("/browse/playlists", playlistId)
                );
                setPlaylist(data);
            } catch (err) {
                const message = err instanceof Error ? err.message : "Failed to load playlist";
                setError(message);
            } finally {
                setIsLoading(false);
            }
        }
        fetchPlaylist();
    }, [playlistId]);

    const handlePlayPreview = (track: DeezerTrack) => {
        if (!track.previewUrl) {
            notify.error("no preview available for this track");
            return;
        }
        preview.toggle(track.deezerId, api.getTrackPreviewStreamUrl(track.artist, track.title));
    };

    // A click on the row toggles its preview; the second click of a double click or tap only ever starts it.
    // The click count can read 1 on a touch screen, so a click soon after the last one counts as the second.
    const lastRowClick = useRef({ id: "", at: 0 });
    const clickRow = (e: React.MouseEvent, track: DeezerTrack) => {
        const now = e.timeStamp;
        const last = lastRowClick.current;
        const second = e.detail > 1 || (last.id === track.deezerId && now - last.at < DOUBLE_CLICK_MS);
        lastRowClick.current = { id: track.deezerId, at: now };
        if (second && previewingId === track.deezerId) return;
        handlePlayPreview(track);
    };

    const handleImport = () => {
        if (!playlist) return;
        router.push(`/import/playlist?url=${encodeURIComponent(playlist.url)}`);
    };

    const totalDuration = playlist?.tracks.reduce((sum, track) => sum + track.durationMs, 0) || 0;

    if (isLoading) {
        return <LoadingScreen />;
    }

    if (error || !playlist) {
        return (
            <PageMessage
                icon={<Music2 />}
                title="Playlist not found"
                description="This playlist may be private or no longer available."
                action={{ label: "Browse playlists", href: "/browse/playlists" }}
            />
        );
    }

    return (
        <div className="min-h-screen bg-gradient-to-b from-[#0a0a0a] to-black section-stack">
            <div className="relative">
                {playlist.imageUrl && (
                    <div className="absolute inset-0 overflow-hidden">
                        <div className="absolute inset-0 scale-110 blur-md opacity-30">
                            <CachedImage
                                src={playlist.imageUrl}
                                alt={playlist.title}
                                fill
                                className="object-cover"
                            />
                        </div>
                        <div className="absolute inset-0 bg-gradient-to-b from-type-track/10 via-[#0a0a0a]/90 to-[#0a0a0a]" />
                    </div>
                )}

                <div className="relative page-shell pt-8 pb-6">
                    <div>
                        <button
                            onClick={() => router.push("/browse/playlists")}
                            className="flex items-center gap-2 text-xs tabular-nums text-[var(--text-muted)] hover:text-white transition-colors mb-6"
                        >
                            <ArrowLeft className="w-3.5 h-3.5" />
                            Browse
                        </button>

                        <div className="flex items-end gap-6">
                            <div className="art w-[140px] h-[140px] md:w-[192px] md:h-[192px] shrink-0">
                                {playlist.imageUrl ? (
                                    <CachedImage
                                        src={playlist.imageUrl}
                                        alt={playlist.title}
                                        fill
                                        sizes="(max-width: 768px) 140px, 192px"
                                        className="object-cover"
                                    />
                                ) : (
                                    <div className="w-full h-full flex items-center justify-center">
                                        <Music2 className="w-16 h-16 text-white/10" />
                                    </div>
                                )}
                            </div>

                            <div className="flex-1 min-w-0 pb-1">
                                <h1 className={cn(heroTitle, "mb-2")}>
                                    {playlist.title}
                                </h1>
                                {playlist.description && (
                                    <p className="text-sm text-[var(--text-muted)] line-clamp-2 mb-3 hidden md:block">
                                        {playlist.description}
                                    </p>
                                )}
                                <div className="flex flex-wrap items-center gap-1 text-sm tabular-nums text-[var(--text-secondary)]">
                                    <MetaLine
                                        items={[
                                            <span key="creator" className="font-medium text-white">{playlist.creator}</span>,
                                            <span key="source" className="inline-flex items-center gap-1.5">
                                                <DeezerIcon className="w-3.5 h-3.5" />
                                                deezer
                                            </span>,
                                            <span key="songs">{plural(playlist.trackCount, "song")}</span>,
                                            totalDuration > 0 && <span>{formatHoursMinutes(totalDuration / 1000)}</span>,
                                        ]}
                                    />
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div className="relative page-shell pb-4">
                <div>
                    <div className="flex items-center gap-3">
                        <Button variant="primary" onClick={handleImport}>
                            <Download className="w-4 h-4" />
                            <span>Import Playlist</span>
                        </Button>

                        {previewingId && (
                            <div className="flex items-center gap-2">
                                <Button variant="icon" onClick={toggleMute} aria-label={isMuted ? "unmute" : "mute"}>
                                    {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                                </Button>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={preview.stop}
                                >
                                    Stop Preview
                                </Button>
                            </div>
                        )}

                        <div className="flex-1" />

                        <a
                            href={playlist.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="p-2.5 rounded-lg text-[var(--text-muted)] hover:text-white hover:bg-white/5 border border-transparent hover:border-white/10 transition-all"
                            title="open in deezer"
                        >
                            <ExternalLink className="w-4 h-4" />
                        </a>
                    </div>
                </div>
            </div>

            <div className="relative page-shell page-end animate-rise">
                <div>
                    {playlist.tracks.length > 0 ? (
                        <div>
                            <SectionHeader type="track" title="Tracks" count={playlist.trackCount} />

                            <TrackListHeader
                                columns="md:grid-cols-[40px_minmax(200px,4fr)_minmax(100px,1fr)_80px]"
                                extras={["Album"]}
                                className="px-3"
                            />

                            <div className="space-y-0.5">
                                {playlist.tracks.map((track, index) => {
                                    const isPreviewing = previewingId === track.deezerId;
                                    const hasPreview = !!track.previewUrl;

                                    return (
                                        <TrackRow
                                            key={track.deezerId}
                                            rowProps={{
                                                "data-track-index": index,
                                                onClick: hasPreview ? (e) => clickRow(e, track) : undefined,
                                            }}
                                            className="px-3"
                                            columns="grid-cols-[40px_1fr_auto] md:grid-cols-[40px_minmax(200px,4fr)_minmax(100px,1fr)_80px]"
                                            index={index}
                                            current={isPreviewing}
                                            playing={isPreviewing}
                                            onPlay={() => handlePlayPreview(track)}
                                            unplayable={hasPreview ? undefined : "no preview available"}
                                            playLabels={previewLabels(track.title)}
                                            title={track.title}
                                            subtitle={track.artist}
                                            coverUrl={track.coverUrl}
                                            extras={[<span key="album" className="truncate">{track.album}</span>]}
                                            duration={Math.round(track.durationMs / 1000)}
                                        />
                                    );
                                })}
                            </div>
                        </div>
                    ) : (
                        <EmptyState
                            icon={<Music2 className="w-12 h-12" />}
                            title="No tracks found"
                            description="This playlist appears to be empty"
                        />
                    )}
                </div>
            </div>

        </div>
    );
}
