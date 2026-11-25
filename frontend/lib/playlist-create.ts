import { useCallback, useRef } from "react";
import { api } from "@/lib/api";
import { newRequestKey } from "@/lib/request-key";

type Held = { key: string; name: string; isPublic: boolean };

/**
 * Making a playlist from a form, safe to retry. A failed create is retried with the same key, so the server returns
 * the playlist the first try made. An edited form, or the next create after a success, is a new key; `forget` drops it.
 */
export function usePlaylistCreate() {
    const held = useRef<Held | null>(null);

    const create = useCallback(async (name: string, isPublic = false) => {
        const last = held.current;
        const sending = last && last.name === name && last.isPublic === isPublic ? last : { key: newRequestKey(), name, isPublic };
        held.current = sending;
        const playlist = await api.createPlaylist(name, isPublic, sending.key);
        held.current = null;
        return playlist;
    }, []);

    const forget = useCallback(() => {
        held.current = null;
    }, []);

    return { create, forget };
}
