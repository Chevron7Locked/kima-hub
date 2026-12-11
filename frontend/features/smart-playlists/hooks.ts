/**
 * TanStack Query hooks for smart playlists: the owner's list, one playlist with its rules read, one page of its
 * result, the live preview of an unsaved draft, and the option lists the rule form picks known library values from.
 */
import { useEffect, useState } from "react";
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryKeys } from "@/hooks/useQueries";
import { MOOD_VALUES } from "./types";
import { withParsedRules } from "./rules";
import type { RuleTree, SmartPlaylistInput, SmartPlaylistSortDir, SmartPlaylistSortField } from "./types";

/** The most of one kind of known value one request of the rule form's option lists takes. */
const OPTION_PAGE = 500;

export function useSmartPlaylistsQuery() {
    return useQuery({
        queryKey: queryKeys.smartPlaylists(),
        queryFn: () => api.getSmartPlaylists(),
        staleTime: 60 * 1000,
    });
}

export function useSmartPlaylistQuery(id: string | undefined) {
    return useQuery({
        queryKey: queryKeys.smartPlaylist(id || ""),
        queryFn: async () => {
            if (!id) throw new Error("Smart playlist ID is required");
            return withParsedRules(await api.getSmartPlaylist(id));
        },
        enabled: !!id,
        staleTime: 60 * 1000,
    });
}

/** One page of a saved smart playlist's result. The rows keep their order while the next page loads. */
export function useSmartPlaylistItemsQuery(id: string | undefined, offset: number, limit: number) {
    return useQuery({
        queryKey: queryKeys.smartPlaylistItems(id || "", offset, limit),
        queryFn: () => {
            if (!id) throw new Error("Smart playlist ID is required");
            return api.getSmartPlaylistItems(id, { offset, limit });
        },
        enabled: !!id,
        placeholderData: keepPreviousData,
        staleTime: 30 * 1000,
    });
}

/** What the preview runs: the rules and the sort and limit the form currently holds. */
export interface SmartPlaylistDraft {
    rules: RuleTree;
    sortField: SmartPlaylistSortField | null;
    sortDir: SmartPlaylistSortDir;
    limit: number | null;
}

/**
 * The value after it has stopped changing for `ms`; `pending` is true while a change is still on its way. What
 * changed is read by content, so a caller that rebuilds its object every render is not seen as always changing.
 */
function useDebounced<T>(value: T, ms: number): { value: T; pending: boolean } {
    const [settled, setSettled] = useState(value);
    const key = JSON.stringify(value);
    const settledKey = JSON.stringify(settled);
    useEffect(() => {
        if (key === settledKey) return;
        const timer = setTimeout(() => setSettled(value), ms);
        return () => clearTimeout(timer);
    }, [key, settledKey, value, ms]);
    return { value: settled, pending: key !== settledKey };
}

/**
 * The matching tracks of an unsaved draft, re-asked a moment after the rules stop changing. `draft` null (an
 * incomplete rule) asks for nothing and reports no result, so a broken rule never shows as "no matches".
 */
export function useSmartPlaylistPreview(draft: SmartPlaylistDraft | null) {
    const { value: settled, pending } = useDebounced(draft, 400);
    const query = useQuery({
        queryKey: queryKeys.smartPlaylistPreview(settled),
        queryFn: () =>
            api.previewSmartPlaylist({
                rules: settled!.rules,
                sortField: settled!.sortField,
                sortDir: settled!.sortDir,
                limit: settled!.limit,
            }),
        enabled: !!settled,
        placeholderData: keepPreviousData,
    });
    // `settledDraft` is the draft the rows on screen were fetched with, whatever is being typed now.
    return { ...query, isDebouncing: pending, settledDraft: settled };
}

export function useCreateSmartPlaylist() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: (data: SmartPlaylistInput) => api.createSmartPlaylist(data),
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: queryKeys.smartPlaylists() });
        },
    });
}

export function useUpdateSmartPlaylist() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: ({ id, data }: { id: string; data: SmartPlaylistInput }) => api.updateSmartPlaylist(id, data),
        onSuccess: (playlist, variables) => {
            queryClient.invalidateQueries({ queryKey: queryKeys.smartPlaylists() });
            queryClient.invalidateQueries({ queryKey: queryKeys.smartPlaylist(variables.id) });
        },
    });
}

export function useDeleteSmartPlaylist() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: (id: string) => api.deleteSmartPlaylist(id),
        onSuccess: (_result, id) => {
            queryClient.invalidateQueries({ queryKey: queryKeys.smartPlaylists() });
            queryClient.removeQueries({ queryKey: queryKeys.smartPlaylist(id) });
        },
    });
}

export interface ValueOption {
    /** An Artist.id or Album.id for the reference fields, the text itself for genre and mood. */
    value: string;
    label: string;
}

/**
 * Canonical artist records for an artist rule, looked up by name on the server as the user types. The value kept in
 * the rule is the record's id, never its name.
 */
export function useArtistOptions(query: string) {
    return useQuery({
        queryKey: ["smart-playlists", "artist-options", query],
        queryFn: async (): Promise<ValueOption[]> => {
            const { artists } = await api.getArtists({ query, filter: "all", sortBy: "name", limit: 50 });
            return artists.map((artist: { id: string; name: string }) => ({ value: artist.id, label: artist.name }));
        },
        staleTime: 5 * 60 * 1000,
        placeholderData: keepPreviousData,
    });
}

/**
 * The library's albums, every one of them however many pages the list takes, so an album past the first page can be
 * picked; the form filters them by what is typed.
 */
export function useAlbumOptions() {
    return useQuery({
        queryKey: ["smart-playlists", "album-options"],
        queryFn: async (): Promise<ValueOption[]> => {
            const options: ValueOption[] = [];
            let total = Number.POSITIVE_INFINITY;
            while (options.length < total) {
                const answer = await api.getAlbums({
                    filter: "all",
                    sortBy: "name",
                    limit: OPTION_PAGE,
                    offset: options.length,
                });
                total = answer.total;
                if (answer.albums.length === 0) break;
                options.push(
                    ...answer.albums.map((album: { id: string; title: string }) => ({ value: album.id, label: album.title })),
                );
            }
            return options;
        },
        staleTime: 5 * 60 * 1000,
    });
}

/**
 * The names of the albums some rules reference, each asked by its id: a saved rule's summary names a handful of
 * albums and never walks the whole library. A rule tree may name far more albums than one page visit should ask
 * for, so only the first few are resolved and the rest keep their raw ids in the summary.
 */
const NAME_LOOKUPS = 20;

export function useAlbumNames(ids: string[]) {
    return useQueries({
        queries: ids.slice(0, NAME_LOOKUPS).map((id) => ({
            queryKey: ["smart-playlists", "album-name", id],
            queryFn: async (): Promise<ValueOption> => {
                const album: { title?: string } = await api.getAlbum(id);
                return { value: id, label: album.title ?? id };
            },
            staleTime: 5 * 60 * 1000,
        })),
    });
}

/**
 * The names of the artists some rules reference, each asked by its id, the same way and under the same cap as the
 * albums: the summary names the artists its rules name and never depends on where the artist list pages them.
 */
export function useArtistNames(ids: string[]) {
    return useQueries({
        queries: ids.slice(0, NAME_LOOKUPS).map((id) => ({
            queryKey: ["smart-playlists", "artist-name", id],
            queryFn: async (): Promise<ValueOption> => {
                const artist: { name?: string } = await api.getArtist(id);
                return { value: id, label: artist.name ?? id };
            },
            staleTime: 5 * 60 * 1000,
        })),
    });
}

/** The genres the library holds, with free text still allowed for a rule like "contains". */
export function useGenreOptions() {
    return useQuery({
        queryKey: ["smart-playlists", "genre-options"],
        queryFn: async (): Promise<ValueOption[]> => {
            const { genres } = await api.getLibraryGenres();
            return genres.map((entry) => ({ value: entry.genre, label: entry.genre }));
        },
        staleTime: 5 * 60 * 1000,
    });
}

/** The moods a song can carry, as the mood rule takes them; the label reads the key in words. */
export const MOOD_OPTIONS: ValueOption[] = MOOD_VALUES.map((value) => ({
    value,
    label: value.replace(/_/g, " "),
}));
