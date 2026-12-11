"use client";

import { Music, Pause, Play } from "lucide-react";
import { CachedImage } from "@/components/ui/CachedImage";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/format";
import {
    playablePlaylist,
    playingItemId,
    type PlaylistEntry,
    type PlaylistTrack,
} from "@/lib/playlist-track";
import { shownTitle } from "@/lib/track-title";
import { isGeneratedKey } from "@/lib/queue-key";
import { useQueueFrom } from "@/lib/queue-source";
import { useAudioControls, useAudioPlayback, useCurrentMedia, useQueueState } from "@/lib/audio-context";
import { usePlayRow } from "@/hooks/usePlayRow";

/** A smart playlist result row as a queue entry: its track id keys the entry, so the playing row is marked. */
export function asEntries(tracks: PlaylistTrack[]): PlaylistEntry[] {
    return tracks.map((track) => ({ id: track.id, track }));
}

interface SmartTrackRowProps {
    track: PlaylistTrack;
    index: number;
    /** The row whose entry is the playing queue entry, or null. */
    playingId: string | null;
    isPlaying: boolean;
    onPlay: (index: number) => void;
}

/** One matching song: the same rows a playlist draws, with the play control that starts the result from here. */
export function SmartTrackRow({ track, index, playingId, isPlaying, onPlay }: SmartTrackRowProps) {
    const isCurrent = playingId === track.id;
    return (
        <div
            aria-current={isCurrent ? "true" : undefined}
            className={cn(
                "grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-2 py-2 md:gap-4 md:px-4",
                "hover:bg-white/[0.03] transition-colors group",
                isCurrent && "bg-white/5",
            )}
        >
            <button
                type="button"
                onClick={() => onPlay(index)}
                aria-label={isCurrent && isPlaying ? "pause" : "play"}
                className="flex h-8 w-8 items-center justify-center"
            >
                {isCurrent && isPlaying ? (
                    <Pause className="h-4 w-4 text-brand" />
                ) : (
                    <>
                        <span className={cn("text-xs tabular-nums text-[var(--text-muted)] group-hover:hidden", isCurrent && "text-brand")}>
                            {index + 1}
                        </span>
                        <Play className="hidden h-4 w-4 text-white group-hover:block" />
                    </>
                )}
            </button>

            <div className="flex min-w-0 items-center gap-3">
                <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-[var(--bg-primary)]">
                    {track.album?.coverArt ? (
                        <CachedImage
                            src={api.getCoverArtUrl(track.album.coverArt, 100)}
                            alt=""
                            fill
                            sizes="40px"
                            className="object-cover"
                        />
                    ) : (
                        <div className="flex h-full w-full items-center justify-center">
                            <Music className="h-5 w-5 text-white/10" />
                        </div>
                    )}
                </div>
                <div className="min-w-0">
                    <p className={cn("truncate text-sm font-bold tracking-tight", isCurrent ? "text-brand" : "text-white")}>
                        {shownTitle(track)}
                    </p>
                    <p className="truncate text-xs tabular-nums text-[var(--text-muted)]">
                        {track.album?.artist?.name || "unknown"}
                        <span className="md:hidden">{` · ${formatTime(track.duration)}`}</span>
                    </p>
                </div>
            </div>

            <div className="flex items-center gap-4">
                <p className="hidden truncate text-xs tabular-nums text-[var(--text-muted)] md:block">
                    {track.album?.title}
                </p>
                <span className="hidden text-xs tabular-nums text-[var(--text-muted)] md:block">
                    {formatTime(track.duration)}
                </span>
            </div>
        </div>
    );
}

interface SmartTrackListProps {
    tracks: PlaylistTrack[];
    source: string;
    /** Plays a pressed row outside this list, e.g. from a whole result the list only shows one page of. */
    onPlayRow?: (index: number, isCurrent: boolean) => void;
}

/** The rows of a result with their play controls, sharing one queue that starts at the pressed row. */
export function SmartTrackList({ tracks, source, onPlayRow }: SmartTrackListProps) {
    const { playTracks } = useAudioControls();
    const { isPlaying } = useAudioPlayback();
    const { currentTrack } = useCurrentMedia();
    const { currentQueueKey } = useQueueState();
    const { playRow } = usePlayRow();

    const entries = asEntries(tracks);
    // The row the playing entry stands for. A queue this list's own play button started names its rows by entry, and
    // one restored from the server names them freshly, so there the playing song stands for its row. A queue another
    // smart list started names rows by song too, which would name a row of this list just the same, so only its own
    // source marks a row: pressing another list's row starts this list's result there instead of pausing that list.
    const isThisCurrent = useQueueFrom(source);
    const playingId =
        isThisCurrent || isGeneratedKey(currentQueueKey)
            ? playingItemId(entries, currentQueueKey, currentTrack?.id)
            : null;

    const handlePlay = (index: number) => {
        const isCurrent = entries[index]?.id === playingId;
        if (onPlayRow) {
            onPlayRow(index, isCurrent);
            return;
        }
        // On the row that is playing the button pauses or resumes it; on another row it starts the list there.
        playRow(isCurrent, () => {
            const queue = playablePlaylist(entries, index);
            if (queue) playTracks(queue.tracks, queue.start, { source });
        });
    };

    return (
        <div>
            {tracks.map((track, index) => (
                <SmartTrackRow
                    key={track.id}
                    track={track}
                    index={index}
                    playingId={playingId}
                    isPlaying={isPlaying}
                    onPlay={handlePlay}
                />
            ))}
        </div>
    );
}

/** The spinner row a loading result shows instead of songs. */
export function SmartTrackSkeleton({ rows = 5 }: { rows?: number }) {
    return (
        <div className="space-y-2" aria-hidden="true">
            {Array.from({ length: rows }, (_, i) => (
                <div key={i} className="flex animate-pulse items-center gap-3 px-2 py-2">
                    <div className="h-8 w-8 rounded bg-white/[0.05]" />
                    <div className="h-10 w-10 rounded-lg bg-white/[0.05]" />
                    <div className="h-2.5 flex-1 rounded bg-white/[0.05]" />
                </div>
            ))}
        </div>
    );
}

/** Where a result's row stands in the whole answer, shown when only a window of it is drawn. */
export function PreviewCount({ shown, total }: { shown: number; total: number }) {
    return (
        <p className="text-xs tabular-nums text-[var(--text-muted)]">
            {shown < total ? `showing ${shown} of ${total}` : `${total}`}
        </p>
    );
}
