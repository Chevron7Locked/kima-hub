import React, { memo, useCallback, useMemo } from "react";
import { Play, Pause, Volume2, ListPlus, Plus } from "lucide-react";
import { cn } from "@/lib/cn";
import type { Track, Album, AlbumSource } from "../types";
import { formatNumber } from "@/lib/format";
import { TrackRow } from "@/components/ui/TrackRow";
import { useDoubleTap } from "@/hooks/useDoubleTap";
import { cascadeStyle } from "@/lib/motion";
import { shownTitle } from "@/lib/track-title";
import { usePlayRow } from "@/hooks/usePlayRow";
import { useLatest } from "@/hooks/useLatest";

interface TrackListProps {
    tracks: Track[];
    album: Album;
    source: AlbumSource;
    currentTrackId: string | undefined;
    onPlayTrack: (track: Track, index: number) => void;
    onAddToQueue: (track: Track) => void;
    onAddToPlaylist: (trackId: string) => void;
    previewTrack: string | null;
    previewPlaying: boolean;
    onPreview: (track: Track) => void;
}

interface SongRowProps {
    track: Track;
    index: number;
    album: Album;
    isOwned: boolean;
    isPlaying: boolean;
    isSounding: boolean;
    isPreviewPlaying: boolean;
    onPlayTrack: (track: Track, index: number, gesture?: "press" | "double") => void;
    onAddToQueue: (track: Track) => void;
    onAddToPlaylist: (trackId: string) => void;
    onPreview: (track: Track) => void;
}

const SongRow = memo(
    function SongRow({
        track,
        index,
        album,
        isOwned,
        isPlaying,
        isSounding,
        isPreviewPlaying,
        onPlayTrack,
        onAddToQueue,
        onAddToPlaylist,
        onPreview,
    }: SongRowProps) {
        const isMissingTrack = !!track.isMissing;
        const isPreviewOnly = !isOwned || isMissingTrack;
        const displayTrackNumber =
            typeof track.trackNumber === "number" ? track.trackNumber : index + 1;

        const handleAddToQueue = useCallback(
            (e: React.MouseEvent) => {
                e.stopPropagation();
                onAddToQueue(track);
            },
            [track, onAddToQueue]
        );

        const handleAddToPlaylist = useCallback(
            (e: React.MouseEvent) => {
                e.stopPropagation();
                onAddToPlaylist(track.id);
            },
            [track.id, onAddToPlaylist]
        );

        const handlePreview = useCallback(
            (e: React.MouseEvent) => {
                e.stopPropagation();
                onPreview(track);
            },
            [track, onPreview]
        );

        const handleRowClick = useCallback(() => {
            if (isPreviewOnly) onPreview(track);
            else onPlayTrack(track, index);
        }, [isPreviewOnly, track, index, onPlayTrack, onPreview]);

        // A double click or tap plays the song; on the one that is current it never pauses.
        const handleRowDouble = useCallback(() => {
            if (isPreviewOnly) onPreview(track);
            else onPlayTrack(track, index, "double");
        }, [isPreviewOnly, track, index, onPlayTrack, onPreview]);

        const doubleTapProps = useDoubleTap(handleRowDouble);

        return (
            <TrackRow
                rowProps={{
                    "data-track-row": true,
                    "data-track-index": index,
                }}
                {...doubleTapProps}
                className={cn(
                    "px-4",
                    isPreviewOnly && "opacity-70 hover:opacity-90",
                    "animate-rise [animation-delay:calc(var(--i)*var(--stagger))]"
                )}
                style={{ "--i": index } as React.CSSProperties}
                columns="grid-cols-[40px_minmax(0,1fr)_auto] md:grid-cols-[40px_minmax(0,2fr)_96px_236px]"
                index={index}
                trackNumber={displayTrackNumber}
                current={isPlaying}
                playing={isSounding}
                onPlay={handleRowClick}
                title={shownTitle(track)}
                titleBadge={
                    <>
                        {isMissingTrack && (
                            <span className="shrink-0 text-micro bg-warning/20 text-warning px-1.5 py-0.5 rounded border border-warning/30 font-medium">
                                MISSING
                            </span>
                        )}
                        {isPreviewOnly && (
                            <span className="shrink-0 text-micro bg-white/10 text-[var(--text-secondary)] px-1.5 py-0.5 rounded border border-white/10 font-medium">
                                Preview
                            </span>
                        )}
                    </>
                }
                subtitle={track.artist?.name && track.artist.name !== album.artist?.name ? track.artist.name : null}
                extras={[
                    isOwned && track.playCount !== undefined && track.playCount > 0 ? (
                        <span key="plays" className="flex items-center gap-1.5 text-xs bg-[var(--bg-hover)] px-2 py-1 rounded-full">
                            <Play className="w-3 h-3" />
                            <span>{formatNumber(track.playCount)}</span>
                        </span>
                    ) : null,
                ]}
                actions={
                    <>
                        {isOwned && !isMissingTrack ? (
                            <>
                                <button
                                    onClick={handleAddToQueue}
                                    className="p-1.5 rounded-lg hover:bg-white/10 transition-all text-[var(--text-secondary)] hover:text-white"
                                    aria-label="add to queue"
                                    title="add to queue"
                                >
                                    <ListPlus className="w-4 h-4" />
                                </button>
                                <button
                                    onClick={handleAddToPlaylist}
                                    className="p-1.5 rounded-lg hover:bg-white/10 transition-all text-[var(--text-secondary)] hover:text-white"
                                    aria-label="add to playlist"
                                    title="add to playlist"
                                >
                                    <Plus className="w-4 h-4" />
                                </button>
                            </>
                        ) : null}
                        {isPreviewOnly ? (
                            <button
                                onClick={handlePreview}
                                className="p-1.5 rounded-lg bg-[var(--bg-hover)] hover:bg-white/10 transition-colors text-white"
                                aria-label={isPreviewPlaying ? "pause preview" : "play preview"}
                            >
                                {isPreviewPlaying ? <Pause className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                            </button>
                        ) : null}
                    </>
                }
                duration={track.duration}
            />
        );
    },
    // The handlers are stable, so a row draws again only when something it shows changes.
    (prevProps, nextProps) => {
        return (
            prevProps.track === nextProps.track &&
            prevProps.album === nextProps.album &&
            prevProps.isPlaying === nextProps.isPlaying &&
            prevProps.isSounding === nextProps.isSounding &&
            prevProps.isPreviewPlaying === nextProps.isPreviewPlaying &&
            prevProps.index === nextProps.index &&
            prevProps.isOwned === nextProps.isOwned &&
            prevProps.onPlayTrack === nextProps.onPlayTrack &&
            prevProps.onAddToQueue === nextProps.onAddToQueue &&
            prevProps.onAddToPlaylist === nextProps.onAddToPlaylist &&
            prevProps.onPreview === nextProps.onPreview
        );
    }
);

export const TrackList = memo(function TrackList({
    tracks,
    album,
    source,
    currentTrackId,
    onPlayTrack,
    onAddToQueue,
    onAddToPlaylist,
    previewTrack,
    previewPlaying,
    onPreview,
}: TrackListProps) {
    const isOwned = source === "library";
    const discNumbers = useMemo(
        () => Array.from(new Set(tracks.map((track) => track.discNumber).filter((disc) => disc != null))),
        [tracks]
    );
    const shouldGroupByDisc = discNumbers.length > 1;
    const { isPlaying: audioPlaying, playRow } = usePlayRow();

    // Rows are memoised, so what a row calls on a press must not be a copy from an older render. These handlers
    // never change and read the list's latest callbacks, current song and `playRow` from a ref.
    const latest = useLatest({ currentTrackId, onPlayTrack, onAddToQueue, onAddToPlaylist, onPreview, playRow });
    // The song that is current pauses or resumes; any other starts the album from it.
    const handlePlayTrack = useCallback((t: Track, i: number, gesture?: "press" | "double") => {
        const { currentTrackId: current, onPlayTrack: play, playRow: row } = latest.current;
        row(current === t.id, () => play(t, i), gesture);
    }, [latest]);
    const handleAddToQueue = useCallback((t: Track) => latest.current.onAddToQueue(t), [latest]);
    const handleAddToPlaylist = useCallback((id: string) => latest.current.onAddToPlaylist(id), [latest]);
    const handlePreview = useCallback((t: Track) => latest.current.onPreview(t), [latest]);

    return (
        <section>
            <div
                data-tv-section="tracks"
                className="divide-y divide-[#1c1c1c]"
                style={cascadeStyle(tracks.length)}
            >
                {tracks.map((track, index) => {
                    const isPlaying = currentTrackId === track.id;
                    const isPreviewPlaying =
                        previewTrack === track.id && previewPlaying;
                    const discNumber = track.discNumber ?? 1;
                    const previousDiscNumber =
                        index > 0 ? tracks[index - 1]?.discNumber ?? 1 : null;
                    const showDiscHeader =
                        shouldGroupByDisc &&
                        (index === 0 || discNumber !== previousDiscNumber);
                    const discLabel = track.discSubtitle?.trim();

                    return (
                        <React.Fragment key={track.id}>
                            {showDiscHeader && (
                                <div className="px-3 md:px-4 py-2 text-xs font-semibold tracking-wide text-[var(--text-secondary)] bg-[#121212]">
                                    Disc {discNumber}{discLabel ? ` -- ${discLabel}` : ""}
                                </div>
                            )}
                            <SongRow
                                track={track}
                                index={index}
                                album={album}
                                isOwned={isOwned}
                                isPlaying={isPlaying}
                                isSounding={isPlaying && audioPlaying}
                                isPreviewPlaying={isPreviewPlaying}
                                onPlayTrack={handlePlayTrack}
                                onAddToQueue={handleAddToQueue}
                                onAddToPlaylist={handleAddToPlaylist}
                                onPreview={handlePreview}
                            />
                        </React.Fragment>
                    );
                })}
                </div>
        </section>
    );
});
