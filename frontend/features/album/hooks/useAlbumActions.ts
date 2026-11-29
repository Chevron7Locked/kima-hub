import { useAudioControls } from "@/lib/audio-context";
import { useAlbumDownload } from "@/hooks/useAlbumDownload";
import { shuffleArray } from "@/lib/shuffle";
import { queueSource } from "@/lib/queue-source";
import { notify } from "@/lib/notify";
import { Album, Track } from "../types";

const toQueueTrack = (track: Track, album: Album) => ({
    id: track.id,
    title: track.title,
    displayTitle: track.displayTitle,
    duration: track.duration,
    artist: {
        name: track.artist?.name || album.artist?.name || "",
        id: track.artist?.id || album.artist?.id || "",
    },
    album: {
        title: album.title,
        id: album.id,
        coverArt: album.coverArt || album.coverUrl,
    },
});

export function useAlbumActions() {
    const {
        playTracks,
        playTrack: playTrackAudio,
        addToQueue: addToQueueAudio,
    } = useAudioControls();
    const startAlbumDownload = useAlbumDownload();

    const requireAlbum = (album: Album | null): album is Album => {
        if (!album) notify.error("album data not available");
        return !!album;
    };

    const playAlbum = (album: Album | null, startIndex: number = 0) => {
        if (!requireAlbum(album) || !album.tracks) return;
        playTracks(album.tracks.map((t) => toQueueTrack(t, album)), startIndex, { source: queueSource.album(album.id) });
    };

    const shufflePlay = (album: Album | null) => {
        if (!requireAlbum(album) || !album.tracks) return;
        playTracks(shuffleArray(album.tracks.map((t) => toQueueTrack(t, album))), 0, {
            source: queueSource.album(album.id),
        });
    };

    const playTrack = (track: Track, album: Album | null) => {
        if (!requireAlbum(album)) return;
        playTrackAudio(toQueueTrack(track, album));
    };

    const addToQueue = (track: Track, album: Album | null) => {
        if (!requireAlbum(album)) return;
        addToQueueAudio(toQueueTrack(track, album));
    };

    const downloadAlbum = async (album: Album | null, e?: React.MouseEvent) => {
        e?.stopPropagation();
        if (!requireAlbum(album)) return;
        await startAlbumDownload(album, album.artist?.name || "Unknown Artist");
    };

    return {
        playAlbum,
        shufflePlay,
        playTrack,
        addToQueue,
        downloadAlbum,
    };
}
