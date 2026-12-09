import { useEffect } from 'react';
import { useAudio, useAudioPlayback } from "@/lib/audio-context";
import { useIsTV } from '@/lib/tv-utils';
import { isTyping } from "@/lib/typing-target";
import { useLatest } from "@/hooks/useLatest";

/** Global playback shortcuts; each key is listed at its case below. */
export function useKeyboardShortcuts() {
  const isTV = useIsTV();
  const {
    isPlaying,
    resumeWithGesture,
    pause,
    next,
    previous,
    seek,
    setVolume,
    volume,
    toggleMute,
    toggleShuffle,
    playbackType,
    currentTrack,
    currentAudiobook,
    currentPodcast,
  } = useAudio();
  const { getCurrentTime } = useAudioPlayback();

  const isPlayingRef = useLatest(isPlaying);
  const pauseRef = useLatest(pause);
  const resumeWithGestureRef = useLatest(resumeWithGesture);
  const nextRef = useLatest(next);
  const previousRef = useLatest(previous);
  const seekRef = useLatest(seek);
  const setVolumeRef = useLatest(setVolume);
  const volumeRef = useLatest(volume);
  const toggleMuteRef = useLatest(toggleMute);
  const toggleShuffleRef = useLatest(toggleShuffle);
  const currentTrackRef = useLatest(currentTrack);
  const currentAudiobookRef = useLatest(currentAudiobook);
  const currentPodcastRef = useLatest(currentPodcast);

  useEffect(() => {
    // Disable keyboard shortcuts on TV - use remote's media keys instead
    if (isTV) return;

    if (!playbackType) return;

    const handleKeyPress = (e: KeyboardEvent) => {
      if (isTyping(e.target)) return;

      // Prevent default for media keys to avoid conflicts
      if ([' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
      }

      switch (e.key.toLowerCase()) {
        case ' ': // Space - Play/Pause
          if (isPlayingRef.current) {
            pauseRef.current();
          } else {
            resumeWithGestureRef.current();
          }
          break;

        case 'arrowright': // Right arrow - Seek forward 10s
          if (playbackType === 'track' || playbackType === 'audiobook' || playbackType === 'podcast') {
            const duration = currentTrackRef.current?.duration || currentAudiobookRef.current?.duration || currentPodcastRef.current?.duration || 0;
            seekRef.current(Math.min(getCurrentTime() + 10, duration));
          }
          break;

        case 'arrowleft': // Left arrow - Seek backward 10s
          if (playbackType === 'track' || playbackType === 'audiobook' || playbackType === 'podcast') {
            seekRef.current(Math.max(getCurrentTime() - 10, 0));
          }
          break;

        case 'arrowup': // Up arrow - Volume up 10%
          setVolumeRef.current(Math.min(volumeRef.current + 0.1, 1));
          break;

        case 'arrowdown': // Down arrow - Volume down 10%
          setVolumeRef.current(Math.max(volumeRef.current - 0.1, 0));
          break;

        case 'm': // M - Toggle mute
          toggleMuteRef.current();
          break;

        case 'n': // N - Next track
          if (playbackType === 'track') {
            nextRef.current();
          }
          break;

        case 'p': // P - Previous track
          if (playbackType === 'track' && !e.shiftKey) { // Avoid conflict with Shift+P
            previousRef.current();
          }
          break;

        case 's': // S - Toggle shuffle
          if (playbackType === 'track') {
            toggleShuffleRef.current();
          }
          break;

        default:
          break;
      }
    };

    window.addEventListener('keydown', handleKeyPress);
    return () => window.removeEventListener('keydown', handleKeyPress);
  }, [isTV, playbackType, getCurrentTime, currentAudiobookRef, currentPodcastRef, currentTrackRef, isPlayingRef, nextRef, pauseRef, previousRef, resumeWithGestureRef, seekRef, setVolumeRef, toggleMuteRef, toggleShuffleRef, volumeRef]);
}
