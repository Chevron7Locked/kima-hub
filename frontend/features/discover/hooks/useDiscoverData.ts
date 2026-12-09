import { useState, useEffect, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DISCOVER_STATUS_KEY, readDiscoverStatus, type DiscoverBatchStatus as BatchStatus } from '@/lib/discover-status';
import { queryKeys, useDiscoverConfigQuery, useDiscoverWeekQuery } from '@/hooks/useQueries';
import type { DiscoverPlaylist, DiscoverConfig } from '../types';

const RUNNING_WEEK_READ_MS = 30_000;
const GENERATION_READ_MS = 10_000;

export function useDiscoverData() {
  const queryClient = useQueryClient();
  const [pendingGeneration, setPendingGeneration] = useState(false);
  const [wasActive, setWasActive] = useState(false);
  const [weekEnds, setWeekEnds] = useState(0);
  const [syncedBatchStatus, setSyncedBatchStatus] = useState<BatchStatus | null>(null);
  const [syncedPending, setSyncedPending] = useState(false);

  const week = useDiscoverWeekQuery();
  const configQuery = useDiscoverConfigQuery();
  const playlist = week.data ?? null;
  const config = configQuery.data ?? null;
  const loading = week.isPending || configQuery.isPending;
  const loadError = week.isError;

  // The server's batch status. SSE events update it as they arrive; while a week runs it is read again every 30 s,
  // so a missed event cannot leave the page showing "generating" after the week has ended. A generation not yet
  // making its week sends no events, so it is read every 10 s. A read older than what was heard since stays unshown.
  const { data: batchStatus = null, refetch: refetchBatchStatus } = useQuery<BatchStatus | null>({
    queryKey: DISCOVER_STATUS_KEY,
    queryFn: () => readDiscoverStatus(queryClient),
    refetchInterval: (query) =>
      query.state.data?.active ? RUNNING_WEEK_READ_MS : query.state.data?.generating ? GENERATION_READ_MS : false,
  });

  const reloadData = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.discoverWeek() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.discoverConfig() }),
    ]);
  }, [queryClient]);

  const setConfig = useCallback(
    (next: DiscoverConfig | null) => queryClient.setQueryData(queryKeys.discoverConfig(), next),
    [queryClient],
  );

  const refreshBatchStatus = useCallback(async () => {
    const { data, error } = await refetchBatchStatus();
    if (error) setPendingGeneration(false);
    return data ?? null;
  }, [refetchBatchStatus]);

  // React to SSE-driven batch status changes (adjusted during render when the status or pending flag changes)
  if (batchStatus !== syncedBatchStatus || pendingGeneration !== syncedPending) {
    setSyncedBatchStatus(batchStatus);
    setSyncedPending(pendingGeneration);

    if (batchStatus) {
      // Clear pending state once batch is confirmed active
      if (batchStatus.active) {
        setPendingGeneration(false);
      }

      // If batch was active and now isn't, reload data
      if (wasActive && !batchStatus.active) {
        setWasActive(false);
        setPendingGeneration(false);
        setWeekEnds((n) => n + 1);
      }

      if (batchStatus.active) {
        setWasActive(true);
      }
    }
  }

  // A week that has ended reloads the playlist, which now holds its songs.
  useEffect(() => {
    if (weekEnds > 0) queryClient.invalidateQueries({ queryKey: queryKeys.discoverWeek() });
  }, [weekEnds, queryClient]);

  const updateTrackLiked = useCallback((albumId: string, isLiked: boolean) => {
    queryClient.setQueryData<DiscoverPlaylist>(queryKeys.discoverWeek(), prev => {
      if (!prev) return prev;
      return {
        ...prev,
        tracks: prev.tracks.map(track =>
          track.albumId === albumId
            ? { ...track, isLiked, likedAt: isLiked ? new Date().toISOString() : null }
            : track
        ),
      };
    });
  }, [queryClient]);

  return {
    playlist,
    config,
    setConfig,
    loading,
    loadError,
    reloadData,
    batchStatus,
    refreshBatchStatus,
    setPendingGeneration,
    updateTrackLiked,
    isGenerating: pendingGeneration || batchStatus?.active || batchStatus?.generating || false,
  };
}
