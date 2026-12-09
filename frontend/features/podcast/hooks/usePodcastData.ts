"use client";

import { pathFor } from "@/lib/paths";
import { useState, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { queryKeys, usePodcastQuery, usePodcastPreviewQuery, useSimilarPodcastsQuery } from "@/hooks/useQueries";
import { useAuth } from "@/lib/auth-context";
import { api } from "@/lib/api";
import type { Podcast, PodcastPreview, DiscoveryPodcast, Episode } from "../types";
import { subscribeQueryEvent } from "@/lib/query-events";

export function usePodcastData() {
  const params = useParams();
  const router = useRouter();
  const { isAuthenticated } = useAuth();
  const podcastId = params.id as string;

  const [sortOrder, setSortOrder] = useState<"newest" | "oldest">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem(
        `kima_podcast_sort_order_${podcastId}`
      );
      return saved === "oldest" ? "oldest" : "newest";
    }
    return "newest";
  });

  const {
    data: podcast,
    isLoading: isPodcastLoading,
    isPlaceholderData: episodesUpdating,
    refetch,
    hasMore,
    loadMore,
    loadingMore,
  } = usePodcastQuery(podcastId, sortOrder);

  // Playback saves progress every 15 s: the saved episode is updated in place
  // on every loaded page, with no request. A change that names no episode
  // reads the podcast again.
  const queryClient = useQueryClient();
  useEffect(() => {
    const unsubscribe = subscribeQueryEvent("podcast-progress-updated", (event) => {
      const { podcastId: savedFor, episodeId, progress } = event.detail as {
        podcastId?: string;
        episodeId?: string;
        progress?: Episode["progress"];
      };
      if (!episodeId || !progress) {
        refetch({ cancelRefetch: false });
        return;
      }
      if (savedFor !== podcastId) return;
      // Only the order on screen: patching the other would mark it fresh and
      // drop a refetch it still owes.
      queryClient.setQueryData<InfiniteData<Podcast | null>>(queryKeys.podcastEpisodes(podcastId, sortOrder), (data) =>
        data && {
          ...data,
          pages: data.pages.map((page) =>
            page && { ...page, episodes: page.episodes.map((ep) => (ep.id === episodeId ? { ...ep, progress } : ep)) },
          ),
        },
      );
    });

    return unsubscribe;
  }, [refetch, queryClient, podcastId, sortOrder]);

  // A show not followed yet is read as a preview; each podcast has its own queries, so nothing carries over.
  const preview = usePodcastPreviewQuery(podcastId, isAuthenticated && !isPodcastLoading && !podcast);
  const previewData = (preview.data as PodcastPreview | undefined) ?? null;
  const previewError = preview.isError && !preview.data ? preview.error?.message || "Could not load podcast" : null;

  // A preview of a show that has since been followed goes to the followed show. A cached preview waits for the fresh
  // read: the show may have been removed since.
  const subscribedId = previewData?.isSubscribed ? previewData.subscribedPodcastId : undefined;
  const previewFresh = !preview.isFetching && !preview.isError;
  useEffect(() => {
    if (!podcast && subscribedId && previewFresh) router.replace(pathFor("/podcasts", subscribedId));
  }, [podcast, subscribedId, previewFresh, router]);

  const rawCoverUrl = podcast?.coverUrl || previewData?.coverUrl;
  const heroImage = rawCoverUrl ? api.getCoverArtUrl(rawCoverUrl, 1200) : null;
  // The token lets a canvas read the cover's pixels for its colours.
  const colorExtractionImage = rawCoverUrl ? api.getCoverArtUrl(rawCoverUrl, 300, true) : null;

  // A show's neighbours come from its categories' charts, worked out by the server for a followed show and a
  // previewed one alike.
  const previewItunesId = previewData?.itunesId ?? null;
  const similarSource = podcast?.id ? { followedId: podcastId } : previewItunesId ? { itunesId: previewItunesId } : null;
  const similarPodcasts: DiscoveryPodcast[] = useSimilarPodcastsQuery(similarSource, isAuthenticated).data ?? [];

  useEffect(() => {
    if (typeof window !== "undefined") {
      localStorage.setItem(
        `kima_podcast_sort_order_${podcastId}`,
        sortOrder
      );
    }
  }, [sortOrder, podcastId]);

  const displayData = podcast || (previewData ? {
    title: previewData.title,
    author: previewData.author,
    description: previewData.description,
    coverUrl: previewData.coverUrl,
    genres: previewData.genres,
    episodes: [],
  } : null);

  const inProgressEpisodes = podcast
    ? podcast.episodes.filter(
        (ep: Episode) =>
          ep.progress &&
          !ep.progress.isFinished &&
          ep.progress.currentTime > 0
      )
    : [];

  // The server pages from the end that was asked for, so the episodes are already in the chosen order.
  const episodes: Episode[] = podcast?.episodes ?? [];

  const isLoading = isPodcastLoading || (!podcast && preview.isPending);

  return {
    podcastId,
    podcast: podcast as Podcast | undefined,
    previewData,
    previewError,
    displayData,
    isLoading,
    heroImage,
    colorExtractionImage,
    similarPodcasts,
    sortOrder,
    setSortOrder,
    inProgressEpisodes,
    episodes,
    episodesUpdating,
    hasMore,
    loadMore,
    loadingMore,
  };
}
