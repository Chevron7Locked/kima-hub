/**
 * The albums an import downloads, from the ids a person chose in its preview. An id names a preview album by its
 * MusicBrainz id or its Spotify id; every edition it names downloads as one album, their songs merged. Each id counts
 * once, and an id the preview does not list is reported, never downloaded. An album marked not downloadable is left
 * out quietly: no source could fetch it.
 */
import type { SpotifyTrack } from "../spotify";
import { nameKey } from "../nameFold";
import type { AlbumToDownload, ImportPreview } from "./types";

/**
 * A show's extra tracks under another edition of one song are one pick, not two: titles compare by `nameKey` (folds
 * letter case, accents and apostrophe shapes), so "DON'T STOP" and "Don’t Stop" are one song. The first stays.
 */
export function mergeEditionTracks(tracks: SpotifyTrack[]): SpotifyTrack[] {
  const seen = new Set<string>();
  return tracks.filter((t) => {
    const key = nameKey(t.title);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A chosen album: the id it was chosen by, and the album with every edition that id names merged in. */
export interface ChosenAlbum {
  id: string;
  album: AlbumToDownload;
}

/** One album per distinct downloadable id the preview lists, editions merged; `unknown` holds the unlisted ids. */
export function chosenAlbums(
  preview: Pick<ImportPreview, "albumsToDownload">,
  ids: string[],
): { albums: ChosenAlbum[]; unknown: string[] } {
  const albums: ChosenAlbum[] = [];
  const unknown: string[] = [];
  for (const id of new Set(ids)) {
    const editions = preview.albumsToDownload.filter((a) => a.albumMbid === id || a.spotifyAlbumId === id);
    if (editions.length === 0) {
      unknown.push(id);
      continue;
    }
    // An album with no `downloadable` mark is downloadable.
    const usable = editions.filter((a) => a.downloadable !== false);
    if (usable.length === 0) continue;
    const tracksNeeded = mergeEditionTracks(usable.flatMap((a) => a.tracksNeeded));
    const album = usable.length === 1 ? usable[0] : { ...usable[0], tracksNeeded, trackCount: tracksNeeded.length };
    albums.push({ id, album });
  }
  return { albums, unknown };
}
