/** TanStack Query hooks for the most-used endpoints; each hook's stale time follows how often its data changes. */

import { useMemo } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { pathFor } from "@/lib/paths";
import type { BrowseGenre, BrowsePlaylistFull, PlaylistPreview } from "@/features/home/types";
import type { Period, StatsResponse } from "@/features/stats/types";
import type { DiscoverConfig, DiscoverPlaylist } from "@/features/discover/types";
import type { Audiobook } from "@/features/audiobook/types";
import { buildRadioRow } from "@/features/home/radioData";

export const queryKeys = {
    artist: (id: string) => ["artist", id] as const,

    album: (id: string) => ["album", id] as const,
    libraryArtists: (params: {
        filter?: string;
        sortBy?: string;
        limit?: number;
        offset?: number;
    }) => ["library", "artists", params] as const,
    libraryAlbums: (params: {
        filter?: string;
        sortBy?: string;
        limit?: number;
        offset?: number;
    }) => ["library", "albums", params] as const,
    libraryTracks: (params: {
        sortBy?: string;
        limit?: number;
        offset?: number;
    }) => ["library", "tracks", params] as const,
    recentlyListened: (limit?: number) =>
        ["library", "recently-listened", limit] as const,
    recentlyAdded: (limit?: number) =>
        ["library", "recently-added", limit] as const,

    recommendations: (limit?: number) => ["recommendations", limit] as const,
    search: (query: string, type?: string, limit?: number) =>
        ["search", query, type, limit] as const,
    discoverSearch: (query: string, type?: string, limit?: number) =>
        ["search", "discover", query, type, limit] as const,
    discoverSimilar: (artist: string, mbid: string) =>
        ["search", "discover", "similar", artist, mbid] as const,

    playlists: () => ["playlists"] as const,
    playlist: (id: string) => ["playlist", id] as const,

    smartPlaylists: () => ["smart-playlists"] as const,
    smartPlaylist: (id: string) => ["smart-playlist", id] as const,
    smartPlaylistItems: (id: string, offset: number, limit: number) =>
        ["smart-playlist", id, "items", offset, limit] as const,
    /** One per rules shape, so an edit asks again and an unchanged form does not. */
    smartPlaylistPreview: (params: unknown) => ["smart-playlist-preview", params] as const,

    mixes: () => ["mixes"] as const,
    mix: (id: string) => ["mix", id] as const,

    popularArtists: (limit?: number) => ["popular-artists", limit] as const,

    audiobooks: () => ["audiobooks"] as const,
    audiobook: (id: string) => ["audiobook", id] as const,
    audiobookSeries: (name: string) => ["audiobook-series", name] as const,

    podcasts: () => ["podcasts"] as const,
    podcast: (id: string) => ["podcast", id] as const,
    podcastEpisodes: (id: string, order: string) => ["podcast", id, order] as const,
    podcastPreview: (id: string) => ["podcast-preview", id] as const,
    podcastSimilar: (source: string, id: string) => ["podcast-similar", source, id] as const,
    podcastsListening: () => ["podcasts", "listening"] as const,
    podcastsForYou: () => ["podcasts", "for-you"] as const,
    podcastCategories: () => ["podcasts", "categories"] as const,
    podcastChart: (category: number | null, limit: number) => ["podcasts", "chart", category ?? "all", limit] as const,
    podcastChartPages: (category: number | null) => ["podcasts", "chart", category ?? "all", "paged"] as const,

    // Browse (Deezer playlists)
    browseAll: () => ["browse", "all"] as const,
    browseSearch: (query: string) => ["browse", "search", query] as const,
    browseGenre: (id: number) => ["browse", "genre", id] as const,
    browsePlaylist: (id: string) => ["browse", "playlist", id] as const,

    stats: (period: Period, tz: string) => ["stats", period, tz] as const,

    // Discover's playlist and settings; the batch status has its own key in lib/discover-status
    discoverWeek: () => ["discover", "week"] as const,
    discoverConfig: () => ["discover", "config"] as const,

    // Library radio data
    radioRow: (scope: string, day: string) => ["library", "radio", "row", scope, day] as const,
    // The collection page's mood band and card dots; refreshed when enrichment or a scan finishes (useEventSource)
    libraryMoodSummary: () => ["library", "mood-summary"] as const,
};

/** A query's `retry`: one more try for a failed request, none for a 404, which is the server saying it is not there. */
export function retryOnceUnlessNotFound(failures: number, error: unknown) {
    return (error as { status?: number }).status !== 404 && failures < 1;
}

export function useRecentlyListenedQuery(limit: number = 10) {
    return useQuery({
        queryKey: queryKeys.recentlyListened(limit),
        queryFn: () => api.getRecentlyListened(limit),
        staleTime: 2 * 60 * 1000,
    });
}

export function useRecentlyAddedQuery(limit: number = 10) {
    return useQuery({
        queryKey: queryKeys.recentlyAdded(limit),
        queryFn: () => api.getRecentlyAdded(limit),
        staleTime: 2 * 60 * 1000,
    });
}

export type LibraryFilter = "owned" | "discovery" | "all";
export type SortOption = "name" | "name-desc" | "recent" | "tracks";

interface LibraryPageParams {
    filter?: LibraryFilter;
    sortBy?: SortOption;
    limit?: number;
    page?: number;
    enabled?: boolean;
}

interface LibraryTracksParams {
    sortBy?: SortOption;
    limit?: number;
    page?: number;
    enabled?: boolean;
}

export function useLibraryArtistsQuery({
    filter = "owned",
    sortBy = "name",
    limit = 40,
    page = 1,
    enabled = true,
}: LibraryPageParams = {}) {
    const offset = (page - 1) * limit;
    return useQuery({
        queryKey: queryKeys.libraryArtists({ filter, sortBy, limit, offset }),
        queryFn: () => api.getArtists({ limit, offset, filter, sortBy }),
        staleTime: 2 * 60 * 1000,
        enabled,
        placeholderData: keepPreviousData,
    });
}

export function useLibraryAlbumsQuery({
    filter = "owned",
    sortBy = "name",
    limit = 40,
    page = 1,
    enabled = true,
}: LibraryPageParams = {}) {
    const offset = (page - 1) * limit;
    return useQuery({
        queryKey: queryKeys.libraryAlbums({ filter, sortBy, limit, offset }),
        queryFn: () => api.getAlbums({ limit, offset, filter, sortBy }),
        staleTime: 2 * 60 * 1000,
        enabled,
        // The last page stays shown while the next loads, so the pager stays usable.
        placeholderData: keepPreviousData,
    });
}

export function useLibraryTracksQuery({
    sortBy = "name",
    limit = 40,
    page = 1,
    enabled = true,
}: LibraryTracksParams = {}) {
    const offset = (page - 1) * limit;
    return useQuery({
        queryKey: queryKeys.libraryTracks({ sortBy, limit, offset }),
        queryFn: () => api.getTracks({ limit, offset, sortBy }),
        staleTime: 2 * 60 * 1000,
        enabled,
        // The last page stays shown while the next loads, so the pager stays usable.
        placeholderData: keepPreviousData,
    });
}

export function useRecommendationsQuery(limit: number = 10) {
    return useQuery({
        queryKey: queryKeys.recommendations(limit),
        queryFn: () => api.getRecommendationsForYou(limit),
        staleTime: 5 * 60 * 1000,
    });
}

/**
 * After following or removing a show: the shows list, and every search, since searching shows and episodes covers
 * only the shows you follow.
 */
export function refreshFollowedShows(queryClient: QueryClient) {
    queryClient.invalidateQueries({ queryKey: queryKeys.podcasts() });
    queryClient.invalidateQueries({ queryKey: ["search"] });
}

export function useSearchQuery(
    query: string,
    type:
        | "all"
        | "artists"
        | "albums"
        | "tracks"
        | "audiobooks"
        | "podcasts"
        | "episodes" = "all",
    limit: number = 20,
    /** Keep the last answer on screen while the next query loads, as a search-as-you-type box does. */
    keepPrevious = false,
) {
    return useQuery({
        queryKey: queryKeys.search(query, type, limit),
        queryFn: ({ signal }) => api.search(query, type, limit, signal),
        placeholderData: keepPrevious ? keepPreviousData : undefined,
        enabled: query.length >= 2, // Only search if query is at least 2 characters
        staleTime: 5 * 60 * 1000,
    });
}

export function useDiscoverSearchQuery(
    query: string,
    type: "music" | "podcasts" | "all" = "music",
    limit: number = 20,
    /** Keep the last answer on screen while the next query loads, as a search-as-you-type box does. */
    keepPrevious = false,
) {
    return useQuery({
        queryKey: queryKeys.discoverSearch(query, type, limit),
        queryFn: ({ signal }) => api.discoverSearch(query, type, limit, signal),
        placeholderData: keepPrevious ? keepPreviousData : undefined,
        enabled: query.length >= 2,
        staleTime: 5 * 60 * 1000,
    });
}

export function useDiscoverSimilarArtistsQuery(artistName: string, mbid: string = "") {
    return useQuery({
        queryKey: queryKeys.discoverSimilar(artistName, mbid),
        queryFn: ({ signal }) => api.discoverSimilarArtists(artistName, mbid, signal),
        enabled: artistName.length > 0,
        staleTime: 30 * 60 * 1000, // similar artists rarely change
    });
}

export function usePlaylistsQuery() {
    return useQuery({
        queryKey: queryKeys.playlists(),
        queryFn: () => api.getPlaylists(),
        staleTime: 1 * 60 * 1000,
    });
}

export function usePlaylistQuery(id: string | undefined) {
    return useQuery({
        queryKey: queryKeys.playlist(id || ""),
        queryFn: async () => {
            if (!id) throw new Error("Playlist ID is required");
            return await api.getPlaylist(id);
        },
        enabled: !!id,
        staleTime: 1 * 60 * 1000,
    });
}

export function useMixesQuery() {
    return useQuery({
        queryKey: queryKeys.mixes(),
        queryFn: () => api.getMixes(),
        staleTime: 5 * 60 * 1000,
    });
}

export function useMixQuery(id: string | undefined) {
    return useQuery({
        queryKey: queryKeys.mix(id || ""),
        queryFn: async () => {
            if (!id) throw new Error("Mix ID is required");
            return await api.getMix(id);
        },
        enabled: !!id,
        staleTime: 5 * 60 * 1000,
    });
}

export function usePopularArtistsQuery(limit: number = 20) {
    return useQuery({
        queryKey: queryKeys.popularArtists(limit),
        queryFn: () => api.getPopularArtists(limit),
        staleTime: 10 * 60 * 1000,
    });
}

export function useAudiobooksQuery() {
    return useQuery({
        queryKey: queryKeys.audiobooks(),
        queryFn: () => api.getAudiobooks(),
        staleTime: 5 * 60 * 1000,
    });
}

export function useAudiobookQuery(id: string | undefined) {
    return useQuery({
        queryKey: queryKeys.audiobook(id || ""),
        queryFn: async () => {
            if (!id) throw new Error("Audiobook ID is required");
            return await api.getAudiobook(id);
        },
        enabled: !!id,
        staleTime: 5 * 60 * 1000,
    });
}

export function usePodcastsQuery() {
    return useQuery({
        queryKey: queryKeys.podcasts(),
        queryFn: () => api.getPodcasts(),
        staleTime: 5 * 60 * 1000,
    });
}

// The most episodes the server returns in one page.
const EPISODE_PAGE = 200;

/**
 * Resolves to null when the podcast is not subscribed (404), so the page can show a preview. Episodes arrive a page at
 * a time: `data.episodes` holds every page loaded so far and `loadMore` fetches the next.
 */
export function usePodcastQuery(
    id: string | undefined,
    order: "newest" | "oldest" = "newest"
) {
    // Numeric IDs are iTunes IDs, not database CUIDs - skip subscription lookup
    const isItunesId = !!id && /^\d+$/.test(id);
    const query = useInfiniteQuery({
        // The order is part of the key: "oldest" must fetch a different page,
        // not just re-sort the newest one.
        queryKey: queryKeys.podcastEpisodes(id || "", order),
        queryFn: async ({ pageParam }) => {
            if (!id) throw new Error("Podcast ID is required");
            if (isItunesId) return null; // iTunes ID - go straight to preview mode

            try {
                return await api.getPodcast(id, { order, limit: EPISODE_PAGE, offset: pageParam });
            } catch (error) {
                // The route answers 404 for a show that does not exist or is not followed: preview mode.
                if ((error as { status?: number }).status === 404) return null;
                // For other errors, throw to trigger error state
                throw error;
            }
        },
        initialPageParam: 0,
        getNextPageParam: (last, pages) => {
            const loaded = pages.reduce((n, page) => n + (page?.episodes.length ?? 0), 0);
            return last && loaded < (last.episodeTotal ?? 0) ? loaded : undefined;
        },
        enabled: !!id,
        staleTime: 5 * 60 * 1000,
        retry: false, // Don't retry 404 errors
        // The other order of the same podcast keeps its page on screen meanwhile;
        // another podcast does not show this one's.
        placeholderData: (previousData, previousQuery) =>
            previousQuery?.queryKey[1] === id ? previousData : undefined,
    });

    // One object per set of pages, so effects keyed on it run when episodes
    // change, not on every render. An episode published between two page
    // reads would appear on both; it is kept once.
    const data = useMemo(() => {
        const first = query.data?.pages[0];
        if (!first) return first;
        const seen = new Set<string>();
        const episodes = query.data!.pages
            .flatMap((page) => page?.episodes ?? [])
            .filter((episode: { id: string }) => !seen.has(episode.id) && !!seen.add(episode.id));
        return { ...first, episodes };
    }, [query.data]);
    return {
        data,
        isLoading: query.isLoading,
        isPlaceholderData: query.isPlaceholderData,
        refetch: query.refetch,
        hasMore: query.hasNextPage,
        loadMore: query.fetchNextPage,
        loadingMore: query.isFetchingNextPage,
    };
}

/** A show not followed yet, read from its directory entry and feed. A show already followed says so. */
export function usePodcastPreviewQuery(id: string, enabled: boolean) {
    return useQuery({
        queryKey: queryKeys.podcastPreview(id),
        queryFn: () => api.previewPodcast(id),
        enabled,
        // Whether the show is followed can change between visits, so every visit asks again.
        staleTime: 0,
        retry: false,
    });
}

/** Shows like one, worked out by the server from its categories' charts, for a followed show or a previewed one. */
export function useSimilarPodcastsQuery(source: { followedId: string } | { itunesId: string } | null, enabled: boolean) {
    const followedId = source && "followedId" in source ? source.followedId : null;
    const itunesId = source && "itunesId" in source ? source.itunesId : null;
    return useQuery({
        queryKey: followedId
            ? queryKeys.podcastSimilar("followed", followedId)
            : queryKeys.podcastSimilar("preview", itunesId ?? ""),
        queryFn: () => (followedId ? api.getSimilarPodcasts(followedId) : api.getPreviewSimilarPodcasts(itunesId!)),
        enabled: enabled && source !== null,
        // The shelf is extra: a failure leaves the page without "more like this".
        retry: false,
    });
}

/**
 * What any signed-in user may know about the server: its public address, and whether they may start downloads.
 * Until the server answers, downloads read as not allowed: the acquire routes are operator-only by default.
 */
export function usePublicConfig() {
    const { data, isError } = useQuery({
        queryKey: ["system", "public-config"],
        queryFn: () => api.getPublicConfig(),
        staleTime: 5 * 60 * 1000,
    });
    // Settled: answered, or failed (and nothing cached to fall back on). Locked: the server has said this listener
    // may not start downloads, so the operator-only message shows (a control is disabled until then either way).
    const canAcquire = data?.canAcquire === true;
    const settled = data !== undefined || isError;
    return { publicUrl: data?.publicUrl ?? "", canAcquire, settled, locked: settled && !canAcquire };
}

/** Apple's chart for a category, or the overall chart for null. */
export function usePodcastChartQuery(category: number | null, limit: number, enabled = true, background = false) {
    return useQuery({
        queryKey: queryKeys.podcastChart(category, limit),
        queryFn: () => api.getPodcastChart(category, limit, 0, background),
        enabled,
        staleTime: 60 * 60 * 1000,
    });
}

/** Episodes in progress across followed shows, and each show's newest unplayed one. */
export function usePodcastListeningQuery(enabled = true) {
    return useQuery({
        queryKey: queryKeys.podcastsListening(),
        queryFn: () => api.getPodcastListening(),
        enabled,
        staleTime: 30 * 1000,
    });
}

/** Rows of shows from the categories of the shows this user follows. */
export function usePodcastsForYouQuery(enabled = true) {
    return useQuery({
        queryKey: queryKeys.podcastsForYou(),
        queryFn: () => api.getPodcastsForYou(),
        enabled,
        staleTime: 10 * 60 * 1000,
    });
}

/** Apple's podcast categories, as the server names them. */
export function usePodcastCategoriesQuery(enabled = true) {
    return useQuery({
        queryKey: queryKeys.podcastCategories(),
        queryFn: () => api.getPodcastCategories(),
        enabled,
        staleTime: 60 * 60 * 1000,
    });
}

export function useRefreshMixesMutation() {
    const queryClient = useQueryClient();

    return useMutation({
        mutationFn: () => api.refreshMixes(),
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: queryKeys.mixes() });
        },
    });
}

type PlaylistCache = Record<string, unknown> | undefined;

/** Every edit to a playlist carries this key, so edits still on their way to the server can be counted. */
const PLAYLIST_EDIT = ["playlist-edit"] as const;

/**
 * Edits to one playlist sent and not yet answered. While any is on its way a fetch would briefly undo it on screen, so
 * only the last edit to settle asks for the playlist; the live stream's echo of this device's own change waits too.
 */
export function playlistEditsInFlight(queryClient: QueryClient, playlistId: string): number {
    return queryClient.isMutating({
        mutationKey: PLAYLIST_EDIT,
        predicate: (mutation) => (mutation.state.variables as { playlistId?: string } | undefined)?.playlistId === playlistId,
    });
}

/**
 * Per playlist, while edits to it are on their way: the playlist as cached before the first of them was shown, and
 * whether any has been accepted. Kept per query client, so each test's client starts clean.
 */
const playlistEditBursts = new WeakMap<QueryClient, Map<string, { before: unknown; anyAccepted: boolean }>>();

function editBursts(queryClient: QueryClient) {
    let bursts = playlistEditBursts.get(queryClient);
    if (!bursts) playlistEditBursts.set(queryClient, (bursts = new Map()));
    return bursts;
}

async function applyOptimisticPlaylistEdit(
    queryClient: QueryClient,
    playlistId: string,
    edit: (old: PlaylistCache) => PlaylistCache,
) {
    await queryClient.cancelQueries({ queryKey: queryKeys.playlist(playlistId) });
    const bursts = editBursts(queryClient);
    if (!bursts.has(playlistId)) {
        bursts.set(playlistId, { before: queryClient.getQueryData(queryKeys.playlist(playlistId)), anyAccepted: false });
    }
    queryClient.setQueryData(queryKeys.playlist(playlistId), edit);
}

/**
 * Every playlist edit ends here. Only the last edit on its way acts: if none was accepted, the playlist returns to how
 * it was before the first was shown; then it is fetched. An edit's own snapshot is never restored alone.
 */
function settlePlaylistEdit(queryClient: QueryClient, playlistId: string, accepted: boolean) {
    const bursts = editBursts(queryClient);
    const burst = bursts.get(playlistId);
    if (burst && accepted) burst.anyAccepted = true;
    if (playlistEditsInFlight(queryClient, playlistId) <= 1) {
        bursts.delete(playlistId);
        if (burst && !burst.anyAccepted && burst.before !== undefined) {
            queryClient.setQueryData(queryKeys.playlist(playlistId), burst.before);
        }
        queryClient.invalidateQueries({ queryKey: queryKeys.playlist(playlistId) });
    }
    queryClient.invalidateQueries({ queryKey: queryKeys.playlists() });
}

export function useAddToPlaylistMutation() {
    const queryClient = useQueryClient();

    return useMutation({
        mutationKey: PLAYLIST_EDIT,
        // `allowRepeats` is the person's answer to "already in this playlist": without it the server skips songs
        // the playlist holds.
        mutationFn: ({
            playlistId,
            trackIds,
            allowRepeats,
        }: {
            playlistId: string;
            trackIds: string[];
            allowRepeats?: boolean;
        }) => api.addTracksToPlaylist(playlistId, trackIds, allowRepeats),
        onSettled: (_, error, variables) => settlePlaylistEdit(queryClient, variables.playlistId, !error),
    });
}

export function useRemoveFromPlaylistMutation() {
    const queryClient = useQueryClient();

    return useMutation({
        mutationKey: PLAYLIST_EDIT,
        mutationFn: ({
            playlistId,
            itemId,
        }: {
            playlistId: string;
            itemId: string;
        }) => api.removeItemFromPlaylist(playlistId, itemId),
        onMutate: (variables) =>
            applyOptimisticPlaylistEdit(queryClient, variables.playlistId, (old) => {
                if (!old || !Array.isArray(old.items)) return old;
                const keep = (item: { id?: string }) => item.id !== variables.itemId;
                return {
                    ...old,
                    items: (old.items as Array<{ id?: string }>).filter(keep),
                    ...(Array.isArray(old.mergedItems) && {
                        mergedItems: (old.mergedItems as Array<{ id?: string }>).filter(keep),
                    }),
                };
            }),
        onSettled: (_, error, variables) => settlePlaylistEdit(queryClient, variables.playlistId, !error),
    });
}

export function useUpdatePlaylistMutation() {
    const queryClient = useQueryClient();

    return useMutation({
        mutationKey: PLAYLIST_EDIT,
        mutationFn: ({
            playlistId,
            data,
        }: {
            playlistId: string;
            data: { name?: string; isPublic?: boolean };
        }) => api.updatePlaylist(playlistId, data),
        onSettled: (_, error, variables) => settlePlaylistEdit(queryClient, variables.playlistId, !error),
    });
}

export function useSetPlaylistReverseMutation() {
    const queryClient = useQueryClient();

    return useMutation({
        mutationKey: PLAYLIST_EDIT,
        mutationFn: ({
            playlistId,
            reverseOrder,
        }: {
            playlistId: string;
            reverseOrder: boolean;
        }) => api.updatePlaylistOrder(playlistId, reverseOrder),
        onMutate: ({ playlistId, reverseOrder }) =>
            applyOptimisticPlaylistEdit(queryClient, playlistId, (old) => {
                if (!old || !Array.isArray(old.items)) return old;
                return {
                    ...old,
                    reverseOrder,
                    items: [...(old.items as unknown[])].reverse(),
                    ...(Array.isArray(old.mergedItems) && {
                        mergedItems: [...(old.mergedItems as unknown[])].reverse(),
                    }),
                };
            }),
        onSettled: (_, error, variables) => settlePlaylistEdit(queryClient, variables.playlistId, !error),
    });
}

export function useDeletePlaylistMutation() {
    const queryClient = useQueryClient();

    return useMutation({
        mutationFn: (playlistId: string) => api.deletePlaylist(playlistId),
        onSuccess: () => {
            queryClient.invalidateQueries({
                queryKey: queryKeys.playlists(),
            });
        },
    });
}

/**
 * `list` (cached, so in display order) with `itemId` moved to just after `afterItemId` in stored order, or to the top
 * for null, which is where the server ranks it. Null when the item is not in the list.
 */
function moveAfter(list: Array<Record<string, unknown>>, itemId: string, afterItemId: string | null, reversed: boolean) {
    const stored = reversed ? [...list].reverse() : [...list];
    const idx = stored.findIndex((entry) => entry.id === itemId);
    if (idx === -1) return null;
    const [moved] = stored.splice(idx, 1);
    if (afterItemId) {
        const afterIdx = stored.findIndex((entry) => entry.id === afterItemId);
        stored.splice(afterIdx !== -1 ? afterIdx + 1 : idx, 0, moved);
    } else {
        stored.unshift(moved);
    }
    return reversed ? stored.reverse() : stored;
}

/**
 * The move the server takes (`afterItemId` in stored order, null for the first) that shows `itemId` right after
 * `shownAfterId` on screen, or at the top for null. A reversed playlist is shown opposite to its stored order.
 */
export function anchorForScreenMove(shownIds: string[], itemId: string, shownAfterId: string | null, reversed: boolean): string | null {
    if (!reversed) return shownAfterId;
    const others = shownIds.filter((id) => id !== itemId);
    if (shownAfterId === null) return others[0] ?? null;
    const at = others.indexOf(shownAfterId);
    return at === -1 ? shownAfterId : others[at + 1] ?? null;
}

/**
 * A playlist after moving `itemId` to just after `afterItemId` (the top for null), as the server will store it. Both
 * lists move (`mergedItems` too). A copy: the cached list is also `previous`, restored on failure.
 */
export function movePlaylistItem<T extends PlaylistCache>(old: T, itemId: string, afterItemId: string | null): T {
    if (!old || !Array.isArray(old.items)) return old;
    const reversed = Boolean((old as { reverseOrder?: boolean }).reverseOrder);
    const items = moveAfter(old.items as Array<Record<string, unknown>>, itemId, afterItemId, reversed);
    if (!items) return old;
    const merged = Array.isArray(old.mergedItems)
        ? moveAfter(old.mergedItems as Array<Record<string, unknown>>, itemId, afterItemId, reversed)
        : null;
    return { ...old, items, ...(merged && { mergedItems: merged }) };
}

export function useMoveTrackInPlaylistMutation() {
    const queryClient = useQueryClient();

    return useMutation({
        mutationKey: PLAYLIST_EDIT,
        mutationFn: ({
            playlistId,
            itemId,
            afterItemId,
        }: {
            playlistId: string;
            itemId: string;
            afterItemId: string | null;
        }) => api.moveTrackInPlaylist(playlistId, itemId, afterItemId),
        onMutate: (variables) =>
            applyOptimisticPlaylistEdit(queryClient, variables.playlistId, (old) =>
                movePlaylistItem(old, variables.itemId, variables.afterItemId),
            ),
        onSettled: (_, error, variables) => settlePlaylistEdit(queryClient, variables.playlistId, !error),
    });
}

interface BrowseAllResponse {
    playlists: PlaylistPreview[];
    genres: BrowseGenre[];
}

export function useBrowseAllQuery() {
    return useQuery({
        queryKey: queryKeys.browseAll(),
        queryFn: async (): Promise<BrowseAllResponse> => {
            return api.get<BrowseAllResponse>("/browse/all");
        },
        retry: false,
        staleTime: 10 * 60 * 1000, // playlists rarely change
    });
}

/** Playlists matching a search the person submitted; asked only once there is one. */
export function useBrowseSearchQuery(query: string | null) {
    return useQuery({
        queryKey: queryKeys.browseSearch(query ?? ""),
        queryFn: async () =>
            (await api.get<{ playlists: PlaylistPreview[] }>(
                `/browse/playlists/search?q=${encodeURIComponent(query ?? "")}&limit=100`,
            )).playlists,
        enabled: query !== null,
        retry: false,
        staleTime: 10 * 60 * 1000,
    });
}

/** The playlists of one genre; asked only once a genre is picked. */
export function useBrowseGenreQuery(genreId: number | null) {
    return useQuery({
        queryKey: queryKeys.browseGenre(genreId ?? -1),
        queryFn: async () =>
            (await api.get<{ playlists: PlaylistPreview[] }>(
                `${pathFor("/browse/genres", genreId ?? -1, "playlists")}?limit=50`,
            )).playlists,
        enabled: genreId !== null,
        retry: false,
        staleTime: 10 * 60 * 1000,
    });
}

/** One Deezer playlist with its songs; a failure shows at once, and a 404 means it is private or gone. */
export function useBrowsePlaylistQuery(id: string) {
    return useQuery({
        queryKey: queryKeys.browsePlaylist(id),
        queryFn: () => api.get<BrowsePlaylistFull>(pathFor("/browse/playlists", id)),
        retry: false,
        staleTime: 10 * 60 * 1000,
    });
}

/** A series' books, for a signed-in person, read on every visit: their progress moves as they listen. */
export function useAudiobookSeriesQuery(name: string, enabled: boolean) {
    return useQuery({
        queryKey: queryKeys.audiobookSeries(name),
        queryFn: async (): Promise<Audiobook[]> => {
            const books = await api.getAudiobookSeries(name);
            return Array.isArray(books) ? books : [];
        },
        enabled,
        retry: false,
        staleTime: 0,
    });
}

/**
 * The stats page's figures for one period, bucketed on the listener's wall clock, read on every visit. Not asked
 * again on failure: the page offers "try again" at once.
 */
export function useStatsQuery(period: Period, enabled: boolean) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return useQuery({
        queryKey: queryKeys.stats(period, tz),
        queryFn: () => api.get<StatsResponse>(`/stats?tz=${encodeURIComponent(tz)}&period=${period}`),
        enabled,
        staleTime: 0,
        retry: false,
    });
}

/** This week's Discover playlist: read on every visit, and again when a week ends, a like lands or a retry queues. */
export function useDiscoverWeekQuery() {
    return useQuery({
        queryKey: queryKeys.discoverWeek(),
        queryFn: async (): Promise<DiscoverPlaylist> => api.getCurrentDiscoverWeekly(),
        staleTime: 0,
        retry: false,
    });
}

/** Discover's settings; a failed read is not an error for the page, which shows the playlist without them. */
export function useDiscoverConfigQuery() {
    return useQuery({
        queryKey: queryKeys.discoverConfig(),
        queryFn: async (): Promise<DiscoverConfig | null> => api.getDiscoverConfig().catch(() => null),
        staleTime: 0,
        retry: false,
    });
}

/**
 * A page's radio stations with their covers, in one request. The server picks each cover once per local day, so the
 * reply is kept by day; a failed one is asked again on its own, so the tiles come back.
 */
export function useRadioRow(scope: "home" | "all") {
    const day = new Date().toLocaleDateString("en-CA");
    return useQuery({
        queryKey: queryKeys.radioRow(scope, day),
        queryFn: async () => buildRadioRow((await api.getRadioRow(scope, Intl.DateTimeFormat().resolvedOptions().timeZone)).stations),
        // Across a day change the tiles keep their covers until the new day's answer; another page's row is never
        // shown.
        placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[3] === scope ? previous : undefined),
        staleTime: 10 * 60 * 1000,
        refetchInterval: (query) => (query.state.status === "error" ? 30_000 : false),
    });
}
