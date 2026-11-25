"use client";

import { useState, useMemo, useRef, useEffect, useLayoutEffect, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useParams, useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { api } from "@/lib/api";
import { useCurrentMedia, useQueueState, useAudioPlayback, useAudioControls } from "@/lib/audio-context";
import { playablePlaylist, playingItemId, playlistTrackToAudio, type PlaylistEntry } from "@/lib/playlist-track";
import { queueSource, useQueueFrom } from "@/lib/queue-source";
import { cn } from "@/lib/cn";
import { shuffleArray } from "@/lib/shuffle";
import { formatHoursMinutes, plural } from "@/lib/format";
import { anchorForScreenMove, queryKeys, usePlaylistQuery, useRemoveFromPlaylistMutation, useDeletePlaylistMutation, useUpdatePlaylistMutation, useSetPlaylistReverseMutation, useMoveTrackInPlaylistMutation, usePublicConfig } from "@/hooks/useQueries";
import { usePreview } from "@/hooks/usePreview";
import { useLeaveDeletedPlaylist } from "@/hooks/useLeaveDeletedPlaylist";
import { useQueryClient } from "@tanstack/react-query";
import { notify } from "@/lib/notify";
import { announcePlaylistEvent } from "@/lib/playlist-events";
import { retryNotice } from "@/lib/pending-retry";
import { mosaicCovers } from "@/features/playlist/coverMosaic";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import {
    Play,
    Trash2,
    Shuffle,
    Eye,
    EyeOff,
    ListPlus,
    ListMusic,
    Volume2,
    RefreshCw,
    AlertCircle,
    X,
    ArrowLeft,
    Share2,
    Copy,
    Check,
    Link as LinkIcon,
    Globe,
    Lock,
    FileX,
    GripVertical,
    ChevronUp,
    ChevronDown,
    ArrowDownUp,
} from "lucide-react";
import { useTrackFormat } from "@/hooks/useTrackFormat";
import { formatTrackDisplay } from "@/lib/track-format";
import { useDoubleTapList } from "@/hooks/useDoubleTap";
import { usePlayRow } from "@/hooks/usePlayRow";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { Button } from "@/components/ui/Button";
import { CachedImage } from "@/components/ui/CachedImage";
import { TrackRow } from "@/components/ui/TrackRow";
import { CoverArt } from "@/components/cards/MediaCard";
import { PageMessage } from "@/components/ui/PageMessage";
import { EmptyState } from "@/components/ui/EmptyState";
import { heroTitle, MetaLine } from "@/components/ui/MediaHero";
import { MediaActionButton, PlayDisc } from "@/components/ui/MediaActionBar";
import { copyText } from "@/lib/clipboard";
import { openActivityPanel } from "@/hooks/useActivityPanel";
import { shownTitle } from "@/lib/track-title";

/** A track row's small icon button; its tooltip is the label in lower case. Clicks never reach the row. */
function RowIconButton({
    label,
    onClick,
    danger = false,
    desktopOnly = false,
    disabled,
    children,
}: {
    label: string;
    onClick: () => void;
    danger?: boolean;
    desktopOnly?: boolean;
    disabled?: boolean;
    children: ReactNode;
}) {
    return (
        <button
            aria-label={label}
            title={label.toLowerCase()}
            disabled={disabled}
            onClick={(e) => {
                e.stopPropagation();
                onClick();
            }}
            className={cn(
                "items-center justify-center rounded-lg hover:bg-white/10 text-[var(--text-muted)] transition-all",
                desktopOnly ? "hidden md:flex w-9 h-9" : "flex w-11 h-11 md:w-9 md:h-9",
                danger ? "hover:text-danger-light" : "hover:text-white",
            )}
        >
            {children}
        </button>
    );
}

interface Track {
    id: string;
    title: string;
    displayTitle?: string | null;
    duration: number;
    album: {
        id?: string;
        title: string;
        coverArt?: string;
        artist: {
            id?: string;
            name: string;
        };
    };
}


interface PlaylistItem extends PlaylistEntry {
    track: Track;
    type?: "track";
    sort?: number;
}

interface PendingTrack {
    id: string;
    type: "pending";
    sort: number;
    pending: {
        id: string;
        artist: string;
        title: string;
        album: string;
        previewUrl: string | null;
        missingFromDisk?: boolean;
    };
}

/**
 * Columns shared by the heading and every row: number or play button, title, album (hidden below md), then the actions
 * and the length. Each class is written out in full so Tailwind compiles it; the heading uses the md part alone.
 */
const TRACK_GRID_MD = "md:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_260px]";
const TRACK_COLUMNS = `grid-cols-[40px_minmax(0,1fr)_152px] ${TRACK_GRID_MD}`;

export default function PlaylistDetailPage() {
    const params = useParams();
    const router = useRouter();
    const queryClient = useQueryClient();
    const { currentTrack } = useCurrentMedia();
    const { currentQueueKey } = useQueueState();
    const { format: trackFormat } = useTrackFormat();
    const { isPlaying } = useAudioPlayback();
    const { playTracks, addToQueue } = useAudioControls();
    const { playRow, playLabel } = usePlayRow();
    const playlistId = params.id as string;

    const { mutateAsync: removeItem } = useRemoveFromPlaylistMutation();
    const { mutateAsync: deletePlaylistMut } = useDeletePlaylistMutation();
    const { mutateAsync: updatePlaylist, isPending: isUpdatingPlaylist } = useUpdatePlaylistMutation();
    const { mutateAsync: setReverseOrder, isPending: isReordering } = useSetPlaylistReverseMutation();
    const { mutateAsync: moveTrack } = useMoveTrackInPlaylistMutation();
    const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
    const [dragOverItemId, setDragOverItemId] = useState<string | null>(null);
    const [isEditingName, setIsEditingName] = useState(false);
    const [editName, setEditName] = useState("");
    const editSaveRef = useRef(false);
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
    const [isHiding, setIsHiding] = useState(false);
    const [retryingTrackId, setRetryingTrackId] = useState<string | null>(null);
    const [removingTrackId, setRemovingTrackId] = useState<string | null>(null);
    const [retryingAll, setRetryingAll] = useState(false);
    const [shareUrl, setShareUrl] = useState<string | null>(null);
    const [shareToken, setShareToken] = useState<string | null>(null);
    const [shareLoading, setShareLoading] = useState(false);
    const [shareCopied, setShareCopied] = useState(false);
    const [showSharePopover, setShowSharePopover] = useState(false);
    const preview = usePreview();
    const listRef = useRef<HTMLDivElement>(null);
    const scrollContainerRef = useRef<HTMLElement | null>(null);
    const [scrollMargin, setScrollMargin] = useState(0);

    // The page scrolls inside #main-content, so that is the virtualizer's scroll element; the list's offset in it is
    // measured where the virtualizer is set up.
    useLayoutEffect(() => {
        const el = document.getElementById("main-content") as HTMLElement | null;
        scrollContainerRef.current = el;
    }, []);

    useEffect(() => {
        if (!showSharePopover) return;
        const handleClickOutside = (e: MouseEvent) => {
            const target = e.target as HTMLElement;
            if (!target.closest("[data-share-popover]")) {
                setShowSharePopover(false);
            }
        };
        const timer = setTimeout(() => {
            document.addEventListener("click", handleClickOutside);
        }, 0);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("click", handleClickOutside);
        };
    }, [showSharePopover]);

    const handlePlayPreview = (pendingId: string) =>
        preview.toggle(pendingId, api.getPendingTrackPreviewStreamUrl(playlistId, pendingId));

    const showRetryProgress = (reloadAfterMs: number) => {
        openActivityPanel("downloads");
        queryClient.invalidateQueries({ queryKey: ["notifications"] });
        setTimeout(() => {
            queryClient.invalidateQueries({
                queryKey: queryKeys.playlist(playlistId),
            });
        }, reloadAfterMs);
    };

    const handleRetryPendingTrack = async (pendingId: string) => {
        setRetryingTrackId(pendingId);
        try {
            await api.retryPendingTrack(playlistId, pendingId);
            showRetryProgress(10000);
        } catch (error) {
            const { title, message, expected } = retryNotice(error, "failed to retry download");
            if (!expected) console.error("Failed to retry download:", error);
            notify.error(title, { message });
        } finally {
            setRetryingTrackId(null);
        }
    };

    const handleRetryAllPending = async () => {
        setRetryingAll(true);
        try {
            const result = await api.retryAllPendingTracks(playlistId);
            if (result.success && result.queued > 0) {
                showRetryProgress(15000);
            } else {
                notify.info("no tracks to retry", { message: result.message });
            }
        } catch (error) {
            console.error("Failed to retry all downloads:", error);
            const { title, message } = retryNotice(error, "failed to retry downloads");
            notify.error(title, { message });
        } finally {
            setRetryingAll(false);
        }
    };

    const handleRemovePendingTrack = async (pendingId: string) => {
        setRemovingTrackId(pendingId);
        try {
            await api.removePendingTrack(playlistId, pendingId);
            queryClient.invalidateQueries({
                queryKey: queryKeys.playlist(playlistId),
            });
            queryClient.invalidateQueries({ queryKey: queryKeys.playlists() });
        } catch (error) {
            console.error("Failed to remove pending track:", error);
            notify.error("failed to remove pending track");
        } finally {
            setRemovingTrackId(null);
        }
    };

    const playlistQuery = usePlaylistQuery(playlistId);
    const { data: playlist, isLoading } = playlistQuery;
    useLeaveDeletedPlaylist(playlistId, playlistQuery);

    const isShared = playlist?.isOwner === false;

    const handleToggleHide = async () => {
        if (!playlist) return;
        setIsHiding(true);
        try {
            if (playlist.isHidden) {
                await api.unhidePlaylist(playlistId);
            } else {
                await api.hidePlaylist(playlistId);
            }

            queryClient.setQueryData(queryKeys.playlist(playlistId), (old: Record<string, unknown>) => ({
                ...old,
                isHidden: !playlist.isHidden,
            }));
            queryClient.invalidateQueries({ queryKey: queryKeys.playlists() });

            if (!playlist.isHidden) {
                router.push("/playlists");
            }
        } catch (error) {
            console.error("Failed to toggle playlist visibility:", error);
            notify.error("failed to update playlist visibility");
        } finally {
            setIsHiding(false);
        }
    };

    const handleTogglePublic = async () => {
        if (!playlist?.isOwner) return;
        try {
            await updatePlaylist({
                playlistId,
                data: { isPublic: !playlist.isPublic },
            });
        } catch {
            notify.error("failed to update playlist visibility");
        }
    };

    // Saves the edited name and closes the editor, which both Enter and leaving the field go through. A failed save
    // tells the person once and leaves the old name.
    const commitName = async () => {
        const trimmed = editName.trim();
        if (trimmed && trimmed !== playlist?.name) {
            try {
                await updatePlaylist({ playlistId, data: { name: trimmed } });
            } catch {
                notify.error("failed to rename playlist");
            }
        }
        setIsEditingName(false);
    };

    const reverseOrder = Boolean(playlist?.reverseOrder);
    const { canAcquire } = usePublicConfig();

    const handleToggleReverse = async () => {
        if (!playlist?.isOwner) return;
        try {
            await setReverseOrder({
                playlistId,
                reverseOrder: !reverseOrder,
            });
        } catch {
            notify.error("failed to update playlist order");
        }
    };

    const coverUrls = useMemo(
        () => mosaicCovers((playlist?.items ?? []).map((item: PlaylistItem) => item.track.album?.coverArt)),
        [playlist],
    );

    const handleRemoveItem = async (itemId: string) => {
        try {
            await removeItem({ playlistId, itemId });
        } catch (error) {
            console.error("Failed to remove track:", error);
            notify.error("failed to remove track");
        }
    };

    const handleDeletePlaylist = async () => {
        try {
            await deletePlaylistMut(playlistId);

            // Every page showing this playlist, this one included, leaves for the list on this signal.
            announcePlaylistEvent("playlist-deleted", { playlistId });
        } catch (error) {
            console.error("Failed to delete playlist:", error);
            notify.error("failed to delete playlist");
        }
    };

    const handleShare = async () => {
        if (shareUrl) {
            setShowSharePopover(true);
            return;
        }
        setShareLoading(true);
        try {
            const result = await api.createShareLink("playlist", playlistId);
            const fullUrl = `${window.location.origin}/share/${result.token}`;
            setShareToken(result.token);
            setShareUrl(fullUrl);
            setShowSharePopover(true);
        } catch (err) {
            console.error("Failed to create share link:", err);
            notify.error("failed to create share link");
        } finally {
            setShareLoading(false);
        }
    };

    const handleCopyShareUrl = async () => {
        if (!shareUrl) return;
        if (await copyText(shareUrl)) {
            setShareCopied(true);
            setTimeout(() => setShareCopied(false), 2000);
        }
    };

    // The one row that is playing: a song listed twice marks the row that was started, not both.
    const playingItem = useMemo(
        () => playingItemId(playlist?.items, currentQueueKey, currentTrack?.id),
        [playlist?.items, currentQueueKey, currentTrack?.id],
    );

    // The loaded queue came from this playlist's play button or one of its rows, sounding or paused: not merely a
    // song of it that was started elsewhere.
    const source = queueSource.playlist(playlistId);
    const isThisPlaylistCurrent = useQueueFrom(source);

    const totalDuration = useMemo(() => {
        if (!playlist?.items) return 0;
        return playlist.items.reduce(
            (sum: number, item: PlaylistItem) =>
                item.unavailable ? sum : sum + (item.track.duration || 0),
            0
        );
    }, [playlist?.items]);

    const handlePlayPlaylist = () => {
        if (!playlist?.items || playlist.items.length === 0) return;

        // This playlist pauses or resumes where it is; otherwise the button starts it.
        playRow(isThisPlaylistCurrent, () => {
            const queue = playablePlaylist(playlist.items);
            if (queue) playTracks(queue.tracks, 0, { source });
        });
    };

    const handlePlayTrack = (index: number, gesture: "press" | "double" = "press") => {
        if (!playlist?.items || playlist.items.length === 0) return;

        // On the row that is playing the button pauses or resumes it; on another row it starts the queue there.
        playRow(playlist.items[index]?.id === playingItem, () => {
            const queue = playablePlaylist(playlist.items, index);
            if (queue) playTracks(queue.tracks, queue.start, { source });
        }, gesture);
    };

    const handleRowTouchEnd = useDoubleTapList((index) => handlePlayTrack(index, "double"));

    const handleAddToQueue = (track: Track) => addToQueue(playlistTrackToAudio(track));

    // ── Drag-to-reorder ──────────────────────────────────────────────────────

    const handleDragStart = (itemId: string) => {
        setDraggedItemId(itemId);
    };

    const handleDragOver = (e: React.DragEvent, itemId: string) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (dragOverItemId !== itemId) {
            setDragOverItemId(itemId);
        }
    };

    const handleDragEnd = () => {
        setDraggedItemId(null);
        setDragOverItemId(null);
    };

    const handleDrop = async (targetItemId: string) => {
        if (!draggedItemId || draggedItemId === targetItemId) {
            handleDragEnd();
            return;
        }
        const shownIds = (playlist?.items ?? []).map((i: PlaylistItem) => i.id);
        const afterItemId = anchorForScreenMove(shownIds, draggedItemId, targetItemId, reverseOrder);
        try {
            await moveTrack({
                playlistId,
                itemId: draggedItemId,
                afterItemId,
            });
        } catch {
            notify.error("failed to reorder track");
        }
        handleDragEnd();
    };

    // ── Up/down keyboard/touch reorder ───────────────────────────────────────

    const handleMoveTrackUp = async (itemId: string) => {
        if (!playlist?.items || playlist.items.length < 2) return;
        const shownIds = playlist.items.map((i: PlaylistItem) => i.id);
        const idx = shownIds.indexOf(itemId);
        if (idx <= 0) return;
        const afterItemId = anchorForScreenMove(shownIds, itemId, idx >= 2 ? shownIds[idx - 2] : null, reverseOrder);
        try {
            await moveTrack({
                playlistId,
                itemId,
                afterItemId,
            });
        } catch {
            notify.error("failed to move track");
        }
    };

    const handleMoveTrackDown = async (itemId: string) => {
        if (!playlist?.items || playlist.items.length < 2) return;
        const shownIds = playlist.items.map((i: PlaylistItem) => i.id);
        const idx = shownIds.indexOf(itemId);
        if (idx === -1 || idx >= shownIds.length - 1) return;
        const afterItemId = anchorForScreenMove(shownIds, itemId, shownIds[idx + 1], reverseOrder);
        try {
            await moveTrack({
                playlistId,
                itemId,
                afterItemId,
            });
        } catch {
            notify.error("failed to move track");
        }
    };

    const rows: (PlaylistItem | PendingTrack)[] = useMemo(
        () => (playlist?.mergedItems || playlist?.items || []) as (PlaylistItem | PendingTrack)[],
        [playlist?.mergedItems, playlist?.items]
    );
    // Each song's place among the playlist's own items (pending tracks do not count), built once per list.
    const placeOf = useMemo(
        () => new Map<string, number>((playlist?.items ?? []).map((item: PlaylistItem, place: number) => [item.id, place])),
        [playlist?.items]
    );

    // The list's offset inside #main-content, re-measured whenever content above it reflows.
    useLayoutEffect(() => {
        const measure = () => {
            if (!listRef.current || !scrollContainerRef.current) return;
            const containerTop = scrollContainerRef.current.getBoundingClientRect().top;
            const listTop = listRef.current.getBoundingClientRect().top;
            const offset = listTop - containerTop + scrollContainerRef.current.scrollTop;
            setScrollMargin(offset);
        };
        measure();
        if (!scrollContainerRef.current || !listRef.current) return;
        const ro = new ResizeObserver(measure);
        ro.observe(scrollContainerRef.current);
        if (listRef.current.parentElement) ro.observe(listRef.current.parentElement);
        return () => ro.disconnect();
    }, [rows.length]);

    const virtualizer = useVirtualizer({
        count: rows.length,
        estimateSize: () => 56,
        overscan: 12,
        getScrollElement: () => scrollContainerRef.current,
        scrollMargin,
    });

    const renderRow = (item: PlaylistItem | PendingTrack, index: number) => {
        if (item.type === "pending") {
            const pending = (item as PendingTrack).pending;
            const isPreviewPlaying = preview.previewId === pending.id;
            const isRetrying = retryingTrackId === pending.id;
            const isRemoving = removingTrackId === pending.id;
            const isMissing = pending.missingFromDisk === true;

            return (
                <div
                    key={`pending-${pending.id}`}
                    className={cn("grid", TRACK_COLUMNS, "gap-4 px-4 py-2 rounded-lg opacity-60 hover:opacity-80 group transition-opacity")}
                >
                    <div className="flex items-center justify-center">
                        {isMissing ? (
                            <FileX className="w-4 h-4 text-warning" />
                        ) : (
                            <AlertCircle className="w-4 h-4 text-danger-light" />
                        )}
                    </div>

                    <div className="flex items-center gap-3 min-w-0">
                        <div className="w-10 h-10 bg-[var(--bg-primary)] border border-white/10 rounded-lg shrink-0 overflow-hidden flex items-center justify-center">
                            <button
                                onClick={() => handlePlayPreview(pending.id)}
                                className="w-full h-full flex items-center justify-center hover:bg-white/5 transition-colors"
                                aria-label="play a 30-second preview"
                                title="play a 30-second preview"
                            >
                                {isPreviewPlaying ? (
                                    <Volume2 className="w-5 h-5 text-brand animate-pulse" />
                                ) : (
                                    <Play className="w-5 h-5 text-[var(--text-muted)] hover:text-white/60" />
                                )}
                            </button>
                        </div>
                        <div className="min-w-0">
                            <p className="text-sm font-medium truncate text-[var(--text-muted)]">
                                {pending.title}
                            </p>
                            <p className="text-xs tabular-nums text-[var(--text-muted)] truncate">
                                {pending.artist}
                            </p>
                        </div>
                    </div>

                    <p className="hidden md:block self-center text-xs tabular-nums text-[var(--text-muted)] truncate">
                        {pending.album}
                    </p>

                    <div className="flex items-center justify-end gap-1">
                        <span className={cn(
                            "text-xs tabular-nums mr-2 hidden sm:inline",
                            isMissing ? "text-warning" : "text-danger-light"
                        )}>
                            {isMissing ? "Missing from disk" : "Failed"}
                        </span>
                        {!isMissing && canAcquire && (
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    handleRetryPendingTrack(pending.id);
                                }}
                                disabled={isRetrying}
                                className={cn(
                                    "w-11 h-11 md:w-9 md:h-9 flex items-center justify-center rounded-lg hover:bg-white/10 transition-all",
                                    isRetrying
                                        ? "text-brand"
                                        : "text-[var(--text-muted)] hover:text-white/60"
                                )}
                                aria-label="retry download"
                                title="retry download"
                            >
                                {isRetrying ? (
                                    <GradientSpinner size="sm" />
                                ) : (
                                    <RefreshCw className="w-4 h-4" />
                                )}
                            </button>
                        )}
                        {playlist?.isOwner && (
                            <RowIconButton label="remove from playlist" danger disabled={isRemoving} onClick={() => handleRemovePendingTrack(pending.id)}>
                                {isRemoving ? (
                                    <GradientSpinner size="sm" />
                                ) : (
                                    <X className="w-4 h-4" />
                                )}
                            </RowIconButton>
                        )}
                    </div>
                </div>
            );
        }

        const playlistItem = item as PlaylistItem;
        const isUnavailable = !!playlistItem.unavailable;
        const isCurrentlyPlaying = !isUnavailable && playingItem === playlistItem.id;
        const trackIndex = placeOf.get(playlistItem.id) ?? index;

        return (
            <TrackRow
                key={playlistItem.id}
                rowProps={{
                    "data-track-index": trackIndex,
                    "aria-current": isCurrentlyPlaying ? "true" : undefined,
                    draggable: !!playlist?.isOwner,
                    onDragStart: (e) => {
                        e.dataTransfer.setData("text/plain", playlistItem.id);
                        e.dataTransfer.effectAllowed = "move";
                        handleDragStart(playlistItem.id);
                    },
                    onDragOver: (e) => handleDragOver(e, playlistItem.id),
                    onDragEnd: handleDragEnd,
                    onDrop: (e) => {
                        e.preventDefault();
                        handleDrop(playlistItem.id);
                    },
                }}
                onDoubleClick={() => handlePlayTrack(trackIndex, "double")}
                onTouchEnd={handleRowTouchEnd}
                columns={TRACK_COLUMNS}
                className={cn(
                    "px-4 border border-transparent",
                    draggedItemId === playlistItem.id && "opacity-50",
                    dragOverItemId === playlistItem.id && "border-brand/40 bg-brand/5",
                )}
                index={trackIndex}
                current={isCurrentlyPlaying}
                playing={isPlaying}
                onPlay={() => handlePlayTrack(trackIndex)}
                unplayable={isUnavailable ? "unavailable" : undefined}
                title={formatTrackDisplay(
                    {
                        title: shownTitle(playlistItem.track),
                        artist: playlistItem.track.album.artist.name,
                        album: playlistItem.track.album.title,
                    },
                    trackFormat,
                )}
                subtitle={
                    <>
                        {isUnavailable && <span className="text-[var(--text-muted)]">unavailable · </span>}
                        {playlistItem.track.album.artist.name}
                    </>
                }
                coverUrl={
                    playlistItem.track.album?.coverArt ? api.getCoverArtUrl(playlistItem.track.album.coverArt, 100) : null
                }
                extras={[playlistItem.track.album.title]}
                duration={playlistItem.track.duration}
                actions={
                    <>
                        {playlist?.isOwner && (
                            <button
                                draggable={false}
                                onDragStart={(e) => {
                                    e.stopPropagation();
                                    e.dataTransfer.setData("text/plain", playlistItem.id);
                                    e.dataTransfer.effectAllowed = "move";
                                    handleDragStart(playlistItem.id);
                                }}
                                onDragEnd={handleDragEnd}
                                aria-label="drag to reorder"
                                className="touch-reveal w-6 h-6 hidden md:flex items-center justify-center rounded opacity-0 group-hover:opacity-60 hover:opacity-100 focus-visible:opacity-100 transition-all cursor-grab active:cursor-grabbing text-[var(--text-muted)] hover:text-white"
                            >
                                <GripVertical className="w-4 h-4" />
                            </button>
                        )}
                        <RowIconButton label="add to queue" disabled={isUnavailable} onClick={() => handleAddToQueue(playlistItem.track)}>
                            <ListPlus className="w-4 h-4" />
                        </RowIconButton>
                        {playlist?.isOwner && (
                            <>
                                <RowIconButton label="move up" desktopOnly onClick={() => handleMoveTrackUp(playlistItem.id)}>
                                    <ChevronUp className="w-4 h-4" />
                                </RowIconButton>
                                <RowIconButton label="move down" desktopOnly onClick={() => handleMoveTrackDown(playlistItem.id)}>
                                    <ChevronDown className="w-4 h-4" />
                                </RowIconButton>
                                <RowIconButton label="remove from playlist" danger onClick={() => handleRemoveItem(playlistItem.id)}>
                                    <X className="w-4 h-4" />
                                </RowIconButton>
                            </>
                        )}
                    </>
                }
            />
        );
    };

    if (isLoading) {
        return <LoadingScreen />;
    }

    if (!playlist) {
        return (
            <PageMessage
                title="Playlist not found"
                description="Deleted or not shared."
                action={{ label: "Your playlists", href: "/playlists" }}
            />
        );
    }

    const heroImage = coverUrls.length > 0 ? api.getCoverArtUrl(coverUrls[0] as string, 500) : null;

    return (
        <div className="min-h-screen bg-gradient-to-b from-[#0a0a0a] to-black section-stack">
            <div className="relative">
                {heroImage && (
                    <div className="absolute inset-0 overflow-hidden">
                        <div className="absolute inset-0 scale-110 blur-md opacity-20">
                            <CachedImage
                                src={heroImage}
                                alt=""
                                fill
                                className="object-cover"
                                priority
                            />
                        </div>
                        <div className="absolute inset-0 bg-gradient-to-b from-transparent via-[#0a0a0a]/80 to-[#0a0a0a]" />
                    </div>
                )}

                <div className="relative page-shell pt-8 pb-6">
                    <div>
                        <button
                            onClick={() => router.push("/playlists")}
                            className="flex items-center gap-2 text-xs tabular-nums text-[var(--text-muted)] hover:text-white transition-colors mb-6"
                        >
                            <ArrowLeft className="w-3.5 h-3.5" />
                            Playlists
                        </button>

                        <div className="flex items-end gap-6">
                            <div className="art flex items-center justify-center w-[140px] h-[140px] md:w-[192px] md:h-[192px] shrink-0">
                                <CoverArt
                                    key={playlistId}
                                    imageUrl={coverUrls.map((url) => api.getCoverArtUrl(url, 300))}
                                    title=""
                                    sizes="192px"
                                    FallbackIcon={ListMusic}
                                />
                            </div>

                            <div className="flex-1 min-w-0 pb-1">
                                {playlist.isOwner && isEditingName ? (
                                    <input
                                        type="text"
                                        value={editName}
                                        onChange={(e) => setEditName(e.target.value)}
                                        onKeyDown={async (e) => {
                                            if (e.key === "Enter") {
                                                // The Enter that confirms a text composition is not a save.
                                                if (e.nativeEvent.isComposing) return;
                                                e.preventDefault();
                                                editSaveRef.current = true;
                                                await commitName();
                                            } else if (e.key === "Escape") {
                                                // Used here: page-wide Escape handlers (TV Back) leave a handled key
                                                // alone.
                                                e.preventDefault();
                                                editSaveRef.current = true;
                                                setIsEditingName(false);
                                            }
                                        }}
                                        onBlur={async () => {
                                            if (editSaveRef.current) {
                                                editSaveRef.current = false;
                                                return;
                                            }
                                            await commitName();
                                        }}
                                        autoFocus
                                        className="w-full border-b border-white/30 bg-transparent text-[clamp(1.75rem,1rem+2.5vw,3rem)] font-bold leading-[1.1] tracking-tight text-white outline-none"
                                    />
                                ) : (
                                    <h1
                                        className={cn(heroTitle, "mb-2", playlist.isOwner && "cursor-text decoration-white/20 decoration-2 underline-offset-4 hover:underline")}
                                        onClick={() => {
                                            if (playlist.isOwner) {
                                                editSaveRef.current = false;
                                                setEditName(playlist.name);
                                                setIsEditingName(true);
                                            }
                                        }}
                                    >
                                        {playlist.name}
                                    </h1>
                                )}

                                <div className="flex flex-wrap items-center gap-1 text-sm tabular-nums text-[var(--text-secondary)]">
                                    <MetaLine
                                        items={[
                                            isShared && playlist.user?.username && (
                                                <span className="font-medium text-white">{playlist.user.username}</span>
                                            ),
                                            <span key="songs">{plural(playlist.items?.length || 0, "song")}</span>,
                                            totalDuration > 0 && <span>{formatHoursMinutes(totalDuration)}</span>,
                                        ]}
                                    />
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                <div className="relative page-shell pb-4">
                    <div className="flex flex-wrap items-center gap-3">
                        {playlist.items?.some((item: PlaylistItem) => !item.unavailable) && (
                            <PlayDisc
                                showPause={isThisPlaylistCurrent && isPlaying}
                                onClick={handlePlayPlaylist}
                                label={playLabel(isThisPlaylistCurrent, "play all")}
                            />
                        )}

                        {playlist.items?.filter((item: PlaylistItem) => !item.unavailable).length > 1 && (
                            <MediaActionButton
                                icon={<Shuffle className="w-5 h-5" />}
                                label="shuffle play"
                                onClick={() => {
                                    const queue = playablePlaylist(playlist.items);
                                    if (queue) playTracks(shuffleArray(queue.tracks), 0, { source });
                                }}
                            />
                        )}

                        {playlist.isOwner && playlist.items && playlist.items.length > 1 && (
                            <MediaActionButton
                                icon={
                                    <ArrowDownUp
                                        className={cn("w-5 h-5 transition-transform duration-200", reverseOrder && "rotate-180")}
                                    />
                                }
                                label="reverse order"
                                onClick={handleToggleReverse}
                                disabled={isReordering}
                                active={reverseOrder}
                                pressed={reverseOrder}
                            />
                        )}

                        {playlist.isOwner && (
                            <div className="relative" data-share-popover>
                                <MediaActionButton
                                    icon={shareLoading ? <GradientSpinner size="sm" /> : <Share2 className="w-5 h-5" />}
                                    label="share playlist"
                                    onClick={handleShare}
                                    disabled={shareLoading}
                                    active={showSharePopover}
                                />

                                {showSharePopover && shareUrl && (
                                    <div className="absolute left-0 top-full mt-2 z-(--z-dropdown) w-80 bg-[var(--bg-hover)] border border-white/10 rounded-lg p-3">
                                        <div className="flex items-center gap-2 mb-2">
                                            <LinkIcon className="w-3.5 h-3.5 text-brand" />
                                            <span className="text-xs text-[var(--text-secondary)]">
                                                Share Link
                                            </span>
                                            <button
                                                onClick={() => setShowSharePopover(false)}
                                                className="ml-auto text-[var(--text-muted)] hover:text-white/60"
                                            >
                                                <X className="w-3.5 h-3.5" />
                                            </button>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <input
                                                type="text"
                                                readOnly
                                                value={shareUrl}
                                                className="flex-1 bg-black/40 border border-white/10 rounded px-2.5 py-1.5 text-xs tabular-nums text-[var(--text-secondary)] outline-none select-all"
                                                onClick={(e) => (e.target as HTMLInputElement).select()}
                                            />
                                            <Button
                                                variant="primary"
                                                size="sm"
                                                onClick={handleCopyShareUrl}
                                                className="flex-shrink-0"
                                            >
                                                {shareCopied ? (
                                                    <Check className="w-3.5 h-3.5" />
                                                ) : (
                                                    <Copy className="w-3.5 h-3.5" />
                                                )}
                                                {shareCopied ? "Copied" : "Copy"}
                                            </Button>
                                        </div>
                                        <button
                                            onClick={async () => {
                                                if (!shareToken) return;
                                                try {
                                                    await api.revokeShareLink(shareToken);
                                                    setShareUrl(null);
                                                    setShareToken(null);
                                                    setShowSharePopover(false);
                                                } catch {
                                                    notify.error("failed to revoke share link");
                                                }
                                            }}
                                            className="text-micro text-[var(--text-muted)] hover:text-danger-light/70 transition-colors mt-1"
                                        >
                                            Revoke link
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}

                        {playlist.isOwner && (
                            <MediaActionButton
                                icon={playlist.isPublic ? <Globe className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
                                label={playlist.isPublic ? "make private" : "make public"}
                                onClick={handleTogglePublic}
                                disabled={isUpdatingPlaylist}
                                active={playlist.isPublic}
                            />
                        )}

                        <MediaActionButton
                            icon={playlist.isHidden ? <Eye className="w-5 h-5" /> : <EyeOff className="w-5 h-5" />}
                            label={playlist.isHidden ? "show playlist" : "hide playlist"}
                            onClick={handleToggleHide}
                            disabled={isHiding}
                            active={playlist.isHidden}
                        />

                        {playlist.isOwner && (
                            <MediaActionButton
                                icon={<Trash2 className="w-5 h-5" />}
                                label="delete playlist"
                                onClick={() => setShowDeleteConfirm(true)}
                            />
                        )}
                    </div>
                </div>
            </div>

            <div className="relative page-shell page-end">
                <div>
                    {playlist.pendingCount > 0 && (
                        <div className="mb-4 px-4 py-2 bg-danger/10 border border-danger/20 rounded-lg flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <AlertCircle className="w-4 h-4 text-danger-light" />
                                <span className="text-xs tabular-nums text-danger-light">
                                    {playlist.pendingCount} track
                                    {playlist.pendingCount !== 1 ? "s" : ""} failed to
                                    download
                                </span>
                            </div>
                            {canAcquire && (
                                <button
                                    onClick={handleRetryAllPending}
                                    disabled={retryingAll}
                                    className="flex items-center gap-1.5 px-3 py-1 text-xs tabular-nums text-danger-light hover:brightness-125 hover:bg-danger/20 rounded transition-colors disabled:opacity-50"
                                >
                                    {retryingAll ? <GradientSpinner size="sm" /> : <RefreshCw className="w-3 h-3" />}
                                    Retry All
                                </button>
                            )}
                        </div>
                    )}

                    {playlist.items?.length > 0 || playlist.pendingTracks?.length > 0 ? (
                        <div className="w-full">
                            <SectionHeader type="track" title="Tracks" count={playlist.items?.length || 0} />

                            <div className={cn("hidden md:grid", TRACK_GRID_MD, "gap-4 px-4 py-2 text-xs text-[var(--text-muted)] border-b border-white/10 mb-2")}>
                                <span className="text-center">#</span>
                                <span>Title</span>
                                <span>Album</span>
                                <span className="text-right">Duration</span>
                            </div>

                            <div
                                ref={listRef}
                                style={{
                                    height: virtualizer.getTotalSize(),
                                    position: "relative",
                                }}
                            >
                                {virtualizer.getVirtualItems().map((vi) => (
                                    <div
                                        key={vi.key}
                                        data-index={vi.index}
                                        ref={virtualizer.measureElement}
                                        style={{
                                            position: "absolute",
                                            top: 0,
                                            left: 0,
                                            width: "100%",
                                            transform: `translateY(${vi.start - virtualizer.options.scrollMargin}px)`,
                                        }}
                                    >
                                        {renderRow(rows[vi.index], vi.index)}
                                    </div>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <EmptyState
                            icon={<ListMusic className="w-10 h-10" />}
                            title="no songs yet"
                            description="add songs with the + on any song row."
                        />
                    )}
                </div>
            </div>

            <ConfirmDialog
                isOpen={showDeleteConfirm}
                onClose={() => setShowDeleteConfirm(false)}
                onConfirm={handleDeletePlaylist}
                title="delete playlist?"
                message={`are you sure you want to delete "${playlist.name}"? this action cannot be undone.`}
                confirmText="delete"
                cancelText="cancel"
                variant="danger"
            />
        </div>
    );
}
