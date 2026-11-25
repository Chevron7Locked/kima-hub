"use client";

import { pathFor } from "@/lib/paths";
import Link from "next/link";
import { useCurrentMedia } from "@/lib/audio-state-context";
import { useAudioControls } from "@/lib/audio-controls-context";
import { usePlayRow } from "@/hooks/usePlayRow";
import { api } from "@/lib/api";
import type { LibraryTrack } from "../types";
import { TrackRow } from "@/components/ui/TrackRow";
import { shownTitle } from "@/lib/track-title";

interface LibraryTracksListProps {
    tracks: LibraryTrack[];
    /** Rows shown; playing any row still queues every track. */
    limit?: number;
}

export function LibraryTracksList({ tracks, limit }: LibraryTracksListProps) {
    const { currentTrack } = useCurrentMedia();
    const { isPlaying, playRow } = usePlayRow();
    const { playTracks } = useAudioControls();

    if (!tracks || tracks.length === 0) {
        return null;
    }

    const handlePlayTrack = (track: LibraryTrack, index: number) => {
        const formattedTracks = tracks.map((t) => ({
            id: t.id,
            title: t.title,
            displayTitle: t.displayTitle,
            duration: t.duration,
            artist: {
                id: t.album.artist.id,
                name: t.album.artist.name,
            },
            album: {
                id: t.album.id,
                title: t.album.title,
                coverArt: t.album.coverUrl ?? undefined,
            },
        }));

        playRow(currentTrack?.id === track.id, () => playTracks(formattedTracks, index));
    };

    return (
        <div className="space-y-1" data-tv-section="search-results-tracks">
            {tracks.slice(0, limit).map((track, index) => {
                const isCurrentTrack = currentTrack?.id === track.id;
                const coverUrl = track.album.coverUrl
                    ? api.getCoverArtUrl(track.album.coverUrl, 48)
                    : null;

                return (
                    <TrackRow
                        key={track.id}
                        rowProps={{ "data-track-index": index }}
                        className="px-2"
                        columns="grid-cols-[40px_1fr_auto]"
                        index={index}
                        current={isCurrentTrack}
                        playing={isPlaying}
                        onPlay={() => handlePlayTrack(track, index)}
                        title={shownTitle(track)}
                        subtitle={
                            <>
                                <Link
                                    href={pathFor("/artist", track.album.artist.id)}
                                    className="hover:underline hover:text-white"
                                >
                                    {track.album.artist.name}
                                </Link>
                                <span className="mx-1">•</span>
                                <Link
                                    href={pathFor("/album", track.album.id)}
                                    className="hover:underline hover:text-white"
                                >
                                    {track.album.title}
                                </Link>
                            </>
                        }
                        coverUrl={coverUrl}
                        duration={track.duration}
                    />
                );
            })}
        </div>
    );
}
