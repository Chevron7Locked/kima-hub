"use client";

import {
    useActiveOperation,
    useCurrentMedia,
    usePlayMode,
    useVolumeState,
} from "@/lib/audio-state-context";
import { useAudioPlayback } from "@/lib/audio-playback-context";
import { useAudioControls } from "@/lib/audio-controls-context";
import { usePlaybackProgress } from "@/hooks/usePlaybackProgress";

/**
 * Gathers the playback context reads for full-surface players, minus the time: a player that shows no clock reads
 * this, so a currentTime tick leaves it alone.
 */
export function usePlayerState() {
    const { currentTrack, currentAudiobook, currentPodcast, playbackType } = useCurrentMedia();
    const { volume, isMuted } = useVolumeState();
    const { isShuffle, repeatMode } = usePlayMode();
    const activeOperation = useActiveOperation();

    const { isPlaying, isBuffering, audioError } = useAudioPlayback();

    const {
        pause,
        resumeWithGesture,
        next,
        previous,
        openOverlay,
        closeOverlay,
        seek,
        skipForward,
        skipBackward,
        setVolume,
        toggleMute,
        toggleShuffle,
        toggleRepeat,
    } = useAudioControls();

    return {
        currentTrack,
        currentAudiobook,
        currentPodcast,
        playbackType,
        volume,
        isMuted,
        isShuffle,
        repeatMode,
        activeOperation,
        isPlaying,
        isBuffering,
        audioError,
        pause,
        resumeWithGesture,
        next,
        previous,
        openOverlay,
        closeOverlay,
        seek,
        skipForward,
        skipBackward,
        setVolume,
        toggleMute,
        toggleShuffle,
        toggleRepeat,
    };
}

/** usePlayerState plus the duration, shown time and progress: only for a player that draws the clock. */
export function usePlayerControls() {
    const state = usePlayerState();
    const { duration, displayTime, progress } = usePlaybackProgress();
    return { ...state, duration, displayTime, progress };
}
