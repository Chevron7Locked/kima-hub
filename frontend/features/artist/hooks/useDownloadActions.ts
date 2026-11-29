import { useCallback } from 'react';
import { api } from '@/lib/api';
import { notify } from "@/lib/notify";
import { isMbid } from "@/lib/mbid";
import { useDownloadContext } from '@/lib/download-context';
import { useAlbumDownload } from '@/hooks/useAlbumDownload';
import { Artist } from '../types';

export function useDownloadActions() {
  const { addPendingDownload, isPendingByMbid } = useDownloadContext();

  const downloadArtist = useCallback(
    async (artist: Artist | null) => {
      if (!artist) return;

      if (!isMbid(artist.mbid)) {
        notify.error("can't download this artist", { message: 'they have no musicbrainz id.' });
        return;
      }

      if (isPendingByMbid(artist.mbid)) return;

      try {
        addPendingDownload('artist', artist.name, artist.mbid);
        await api.downloadArtist(artist.name, artist.mbid);
      } catch (error: unknown) {
        console.error('Failed to download artist:', error);
        notify.error('failed to download artist', { message: error instanceof Error ? error.message : undefined });
      }
    },
    [addPendingDownload, isPendingByMbid]
  );

  const downloadAlbum = useAlbumDownload();

  return {
    downloadArtist,
    downloadAlbum,
  };
}
