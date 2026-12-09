import { api } from "@/lib/api";
import { pathFor } from "@/lib/paths";
import { shownTitle } from "@/lib/track-title";
import type { CurrentMedia } from "@/lib/audio-state-context";

/** What every surface (mini player, TV bar, lock screen) says is playing; each asks for the cover size it draws. */
export interface NowPlaying {
    title: string;
    artist: string;
    album: string;
    coverUrl: string | null;
    albumLink: string | null;
    artistLink: string | null;
    mediaLink: string | null;
}

/**
 * The loaded song, book or episode as text, cover and links; null when nothing of the playing type is loaded. A song
 * without an artist or album name reads "unknown artist" / "unknown album"; a book or episode keeps its source's text.
 */
export function nowPlaying(media: CurrentMedia, coverSize: number): NowPlaying | null {
    const { currentTrack, currentAudiobook, currentPodcast, playbackType } = media;

    if (playbackType === "track" && currentTrack) {
        const albumLink = currentTrack.album?.id ? pathFor("/album", currentTrack.album.id) : null;
        return {
            title: shownTitle(currentTrack),
            artist: currentTrack.artist?.name || "unknown artist",
            album: currentTrack.album?.title || "unknown album",
            coverUrl: currentTrack.album?.coverArt ? api.getCoverArtUrl(currentTrack.album.coverArt, coverSize) : null,
            albumLink,
            artistLink: currentTrack.artist?.id ? pathFor("/artist", currentTrack.artist.id) : null,
            mediaLink: albumLink,
        };
    }

    if (playbackType === "audiobook" && currentAudiobook) {
        return {
            title: currentAudiobook.title,
            artist: currentAudiobook.author || "",
            album: currentAudiobook.narrator ? `narrated by ${currentAudiobook.narrator}` : "audiobook",
            coverUrl: currentAudiobook.coverUrl ? api.getCoverArtUrl(currentAudiobook.coverUrl, coverSize) : null,
            albumLink: null,
            artistLink: null,
            mediaLink: pathFor("/audiobooks", currentAudiobook.id),
        };
    }

    if (playbackType === "podcast" && currentPodcast) {
        return {
            title: currentPodcast.title,
            artist: currentPodcast.podcastTitle || "",
            album: "podcast",
            coverUrl: currentPodcast.coverUrl ? api.getCoverArtUrl(currentPodcast.coverUrl, coverSize) : null,
            albumLink: null,
            artistLink: null,
            mediaLink: pathFor("/podcasts", currentPodcast.id.split(":")[0]),
        };
    }

    return null;
}

/** The id of whatever is loaded, so a change of song, book or episode can be told from a change inside one. */
export function currentMediaId(
    media: Pick<CurrentMedia, "currentTrack" | "currentAudiobook" | "currentPodcast">,
): string | null {
    return media.currentTrack?.id ?? media.currentAudiobook?.id ?? media.currentPodcast?.id ?? null;
}
