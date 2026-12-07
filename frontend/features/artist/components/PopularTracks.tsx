import React from "react";
import { TrackRow } from "@/components/ui/TrackRow";
import { Play } from "lucide-react";
import { api } from "@/lib/api";
import type { Track, Artist } from "../types";
import { formatNumber } from "@/lib/format";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { cascadeStyle } from "@/lib/motion";
import { useDoubleTapList } from "@/hooks/useDoubleTap";
import { shownTitle } from "@/lib/track-title";
import { previewLabels } from "@/lib/preview-labels";
import { usePlayRow } from "@/hooks/usePlayRow";

// A top track without a library album is not owned, so it can only be previewed.
const isUnownedTrack = (track: Track) =>
    !track.album?.id || !track.album?.title || track.album.title === "Unknown Album";

interface PopularTracksProps {
    tracks: Track[];
    artist: Artist;
    currentTrackId: string | undefined;
    onPlayTrack: (track: Track) => void;
    /** The song whose preview is loading or playing. */
    previewTrack: string | null;
    onPreview: (track: Track) => void;
}

export const PopularTracks: React.FC<PopularTracksProps> = ({
    tracks,
    artist,
    currentTrackId,
    onPlayTrack,
    previewTrack,
    onPreview,
}) => {
    const { isPlaying: audioPlaying, playRow } = usePlayRow();
    // A song the library has plays or pauses; one it has not toggles its preview.
    const activate = (track: Track, gesture: "press" | "double" = "press") => {
        // A double click or tap starts a preview and never stops the one under way.
        if (isUnownedTrack(track)) {
            if (gesture === "press" || previewTrack !== track.id) onPreview(track);
        } else {
            playRow(currentTrackId === track.id, () => onPlayTrack(track), gesture);
        }
    };
    const onTouchEnd = useDoubleTapList((index) => {
        if (tracks[index]) activate(tracks[index], "double");
    });

    return (
        <section>
            <SectionHeader type="track" title="Popular" />
            <div data-tv-section="tracks" style={cascadeStyle(Math.min(tracks.length, 10))}>
                {tracks.slice(0, 10).map((track, index) => {
                    const isCurrent = currentTrackId === track.id;
                    const isPreviewing = previewTrack === track.id;
                    const isUnowned = isUnownedTrack(track);
                    const coverUrl = track.album?.coverArt
                        ? api.getCoverArtUrl(track.album.coverArt, 80)
                        : null;

                    return (
                        <TrackRow
                            key={track.id}
                            rowProps={{
                                "data-track-row": true,
                                "data-track-index": index,
                            }}
                            className="animate-rise [animation-delay:calc(var(--i)*var(--stagger))]"
                            style={{ "--i": index } as unknown as React.CSSProperties}
                            onDoubleClick={() => activate(track, "double")}
                            onTouchEnd={onTouchEnd}
                            columns="grid-cols-[40px_1fr_auto] md:grid-cols-[40px_minmax(200px,4fr)_minmax(80px,1fr)_80px]"
                            index={index}
                            // A preview loading or playing shows like a library song playing: a touch screen has no
                            // hover to show it.
                            current={isCurrent || isPreviewing}
                            playing={(isCurrent && audioPlaying) || isPreviewing}
                            onPlay={() => activate(track)}
                            playLabels={isUnowned ? previewLabels(shownTitle(track)) : undefined}
                            title={shownTitle(track)}
                            subtitle={artist.name}
                            coverUrl={coverUrl}
                            titleBadge={
                                isUnowned ? (
                                    <span className="shrink-0 text-micro bg-white/10 text-[var(--text-secondary)] px-1.5 py-0.5 rounded font-medium">
                                        Preview
                                    </span>
                                ) : undefined
                            }
                            extras={[
                                track.playCount !== undefined && track.playCount > 0 ? (
                                    <span key="plays" className="flex items-center gap-1">
                                        <Play className="w-3 h-3" />
                                        {formatNumber(track.playCount)}
                                    </span>
                                ) : null,
                            ]}
                            duration={track.duration}
                        />
                    );
                })}
            </div>
        </section>
    );
};
