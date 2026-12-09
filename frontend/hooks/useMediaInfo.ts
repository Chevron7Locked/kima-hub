import { useMemo } from "react";
import { useCurrentMedia } from "@/lib/audio-context";
import { nowPlaying } from "@/lib/now-playing";

interface MediaInfo {
    title: string;
    subtitle: string;
    coverUrl: string | null;
    albumLink: string | null;
    artistLink: string | null;
    mediaLink: string | null;
    hasMedia: boolean;
}

export function useMediaInfo(coverSize: number = 100): MediaInfo {
    const {
        currentTrack,
        currentAudiobook,
        currentPodcast,
        playbackType,
    } = useCurrentMedia();

    return useMemo(() => {
        const hasMedia = !!(currentTrack || currentAudiobook || currentPodcast);
        const shown = nowPlaying({ currentTrack, currentAudiobook, currentPodcast, playbackType }, coverSize);
        if (!shown) {
            return {
                title: "Not Playing",
                subtitle: "Select something to play",
                coverUrl: null,
                albumLink: null,
                artistLink: null,
                mediaLink: null,
                hasMedia,
            };
        }
        return {
            title: shown.title,
            subtitle: shown.artist,
            coverUrl: shown.coverUrl,
            albumLink: shown.albumLink,
            artistLink: shown.artistLink,
            mediaLink: shown.mediaLink,
            hasMedia,
        };
    }, [currentTrack, currentAudiobook, currentPodcast, playbackType, coverSize]);
}
