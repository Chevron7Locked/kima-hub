import { useState, useEffect, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { DISCOVER_STATUS_KEY, readDiscoverStatus, type DiscoverBatchStatus as BatchStatus } from '@/lib/discover-status';
import type { DiscoverPlaylist, DiscoverConfig } from '../types';

const RUNNING_WEEK_READ_MS = 30_000;
const GENERATION_READ_MS = 10_000;

export function useDiscoverData() {
  const queryClient = useQueryClient();
  const [playlist, setPlaylist] = useState<DiscoverPlaylist | null>(null);
  const [config, setConfig] = useState<DiscoverConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [pendingGeneration, setPendingGeneration] = useState(false);
  const [wasActive, setWasActive] = useState(false);
  const [reloadRequest, setReloadRequest] = useState(0);
  const [syncedBatchStatus, setSyncedBatchStatus] = useState<BatchStatus | null>(null);
  const [syncedPending, setSyncedPending] = useState(false);

  // The server's batch status. SSE events update it as they arrive; while a week runs it is read again every 30 s,
  // so a missed event cannot leave the page showing "generating" after the week has ended. A generation not yet
  // making its week sends no events, so it is read every 10 s. A read older than what was heard since stays unshown.
  const { data: batchStatus = null, refetch: refetchBatchStatus } = useQuery<BatchStatus | null>({
    queryKey: DISCOVER_STATUS_KEY,
    queryFn: () => readDiscoverStatus(queryClient),
    refetchInterval: (query) =>
      query.state.data?.active ? RUNNING_WEEK_READ_MS : query.state.data?.generating ? GENERATION_READ_MS : false,
  });

  const loadData = useCallback(() => {
    return Promise.all([
      api.getCurrentDiscoverWeekly(),
      api.getDiscoverConfig().catch(() => null),
    ])
      .then(([playlistData, configData]) => {
        setPlaylist(playlistData);
        setConfig(configData);
      })
      .catch(() => setLoadError(true));
  }, []);

  const reloadData = useCallback(() => {
    setLoadError(false);
    return loadData();
  }, [loadData]);

  const refreshBatchStatus = useCallback(async () => {
    const { data, error } = await refetchBatchStatus();
    if (error) setPendingGeneration(false);
    return data ?? null;
  }, [refetchBatchStatus]);

  useEffect(() => {
    loadData().then(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only
  }, []);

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
        setLoadError(false);
        setReloadRequest((n) => n + 1);
      }

      if (batchStatus.active) {
        setWasActive(true);
      }
    }
  }

  useEffect(() => {
    if (reloadRequest > 0) loadData();
  }, [reloadRequest, loadData]);

  const updateTrackLiked = useCallback((albumId: string, isLiked: boolean) => {
    setPlaylist(prev => {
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
  }, []);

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
