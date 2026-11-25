"use client";

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "./useQueries";
import { subscribePlaylistEvent } from "@/lib/playlist-events";

/**
 * On a playlist's page: when that playlist is gone (deleted here or elsewhere, or the server answers "not found" for
 * one the page showed; `query` is the page's playlist query), move to the playlist list once and drop it from cache.
 */
export function useLeaveDeletedPlaylist(playlistId: string, query: { data: unknown; error: unknown }): void {
    const serverSaysGone = query.data != null && (query.error as { status?: number } | null)?.status === 404;
    const router = useRouter();
    const queryClient = useQueryClient();
    // Read through a ref: the cleanup below must run only when the page closes or shows another playlist, never
    // because the router object changed.
    const routerRef = useRef(router);
    useLayoutEffect(() => {
        routerRef.current = router;
    });
    // The playlist this page found gone, if any.
    const goneRef = useRef<string | null>(null);

    const leave = useCallback((id: string) => {
        if (goneRef.current === id) return;
        goneRef.current = id;
        routerRef.current.replace("/playlists");
    }, []);

    useEffect(() => {
        const stop = subscribePlaylistEvent("playlist-deleted", (detail) => {
            if (detail?.playlistId === playlistId) leave(playlistId);
        });
        return () => {
            stop();
            if (goneRef.current === playlistId) queryClient.removeQueries({ queryKey: queryKeys.playlist(playlistId) });
        };
    }, [playlistId, queryClient, leave]);

    useEffect(() => {
        if (serverSaysGone) leave(playlistId);
    }, [serverSaysGone, playlistId, leave]);
}
