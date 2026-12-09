import { useCallback } from 'react';
import { api } from '@/lib/api';
import { useAudioControls } from '@/lib/audio-context';
import { Artist } from '../types';
import { shuffleArray } from '@/lib/shuffle';
import { queueSource } from '@/lib/queue-source';
import { notify } from '@/lib/notify';

export function useArtistActions() {
  // Use controls-only hook to avoid re-renders from playback state changes
  const { playTracks } = useAudioControls();

  const playOwnedTracks = useCallback(
    async (artist: Artist | null, shuffle: boolean) => {
      if (!artist) {
        return;
      }

      try {
        // The server builds the queue: every owned album, newest first, track 1 to end, then the next album.
        const { tracks } = await api.getArtistPlayTracks(artist.id);

        if (tracks.length === 0) {
          return;
        }

        playTracks(shuffle ? shuffleArray(tracks) : tracks, 0, { source: queueSource.artist(artist.id) });
      } catch {
        notify.error("couldn't play this artist", { groupKey: 'artist-play-failed' });
      }
    },
    [playTracks]
  );

  const playAll = useCallback(
    (artist: Artist | null) => playOwnedTracks(artist, false),
    [playOwnedTracks]
  );

  const shufflePlay = useCallback(
    (artist: Artist | null) => playOwnedTracks(artist, true),
    [playOwnedTracks]
  );

  return {
    playAll,
    shufflePlay,
  };
}
