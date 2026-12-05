import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAudio } from "@/lib/audio-context";
import { notify } from "@/lib/notify";
import { api } from "@/lib/api";
import { queueSource } from "@/lib/queue-source";
import { showGenerationUnderWay } from "@/lib/discover-status";
import { DiscoverTrack, DiscoverPlaylist } from "../types";

export function useDiscoverActions(
    playlist: DiscoverPlaylist | null,
    onGenerationComplete?: () => void,
    isGenerating?: boolean,
    refreshBatchStatus?: () => Promise<unknown>,
    setPendingGeneration?: (pending: boolean) => void,
    updateTrackLiked?: (albumId: string, isLiked: boolean) => void
) {
    const { playTracks } = useAudio();
    const queryClient = useQueryClient();

    const handleGenerate = useCallback(async () => {
        if (isGenerating) {
            return;
        }

        // Set optimistic state immediately to prevent double-clicks
        setPendingGeneration?.(true);

        try {
            await api.generateDiscoverWeekly();
            showGenerationUnderWay(queryClient);

            // The status read after the server took the request says whether it is generating, so pending ends there.
            if (refreshBatchStatus) {
                await refreshBatchStatus();
            }
            setPendingGeneration?.(false);
        } catch (error: unknown) {
            console.error("Generation failed:", error);
            setPendingGeneration?.(false);
            const err = error as Error & { status?: number };
            if (err.status === 409) {
                notify.info("a discover playlist is already being generated");
                showGenerationUnderWay(queryClient);
                // Refresh status in case UI is out of sync
                if (refreshBatchStatus) {
                    await refreshBatchStatus();
                }
            } else {
                // A 503 means the server could not take, or lost, its lock before queuing: nothing was queued, so
                // asking again is safe.
                const message = err.status === 503 ? "try again in a moment" : err.message || undefined;
                notify.error("failed to generate discover playlist", { message });
            }
        }
    }, [isGenerating, refreshBatchStatus, setPendingGeneration, queryClient]);

    const handleLike = useCallback(
        async (track: DiscoverTrack) => {
            const newLikedState = !track.isLiked;
            
            // Optimistically update UI immediately
            updateTrackLiked?.(track.albumId, newLikedState);
            
            try {
                if (track.isLiked) {
                    await api.unlikeDiscoverAlbum(track.albumId);
                } else {
                    await api.likeDiscoverAlbum(track.albumId);
                }

                // Reload to sync with server state
                onGenerationComplete?.();
            } catch (error: unknown) {
                console.error("Like failed:", error);
                // Revert optimistic update on error
                updateTrackLiked?.(track.albumId, track.isLiked);
                notify.error("failed to update discover album", { message: error instanceof Error ? error.message : undefined });
            }
        },
        [onGenerationComplete, updateTrackLiked]
    );

    const formatPlaylistTracks = useCallback(() => {
        if (!playlist || playlist.tracks.length === 0) return null;
        return playlist.tracks.map((track) => ({
            id: track.id,
            title: track.title,
            artist: { name: track.artist },
            album: {
                id: track.albumId,
                title: track.album,
                coverArt: track.coverUrl || undefined,
            },
            duration: track.duration || 0,
        }));
    }, [playlist]);

    const handlePlayPlaylist = useCallback(() => {
        const formattedTracks = formatPlaylistTracks();
        if (!formattedTracks) return;
        playTracks(formattedTracks, 0, { source: queueSource.discover });
    }, [formatPlaylistTracks, playTracks]);

    const handlePlayTrack = useCallback(
        (index: number) => {
            const formattedTracks = formatPlaylistTracks();
            if (!formattedTracks) return;
            playTracks(formattedTracks, index, { source: queueSource.discover });
        },
        [formatPlaylistTracks, playTracks]
    );

    return {
        handleGenerate,
        handleLike,
        handlePlayPlaylist,
        handlePlayTrack,
    };
}
