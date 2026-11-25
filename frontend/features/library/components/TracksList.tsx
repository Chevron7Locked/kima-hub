"use client";

import { useState, memo, useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Track } from "../types";
import { PlaylistSelector } from "@/components/ui/PlaylistSelector";
import { LibraryListStatus } from "./LibraryGrid";
import { TrackRow } from "@/components/ui/TrackRow";
import { AudioLines, Ellipsis, ListPlus, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { useCurrentMedia } from "@/lib/audio-state-context";
import { usePlayRow } from "@/hooks/usePlayRow";
import { useLatest } from "@/hooks/useLatest";
import { useDoubleTap } from "@/hooks/useDoubleTap";
import { cascadeStyle } from "@/lib/motion";
import { shownTitle } from "@/lib/track-title";
import { useDialog } from "@/hooks/useDialog";

interface TracksListProps {
    tracks: Track[];
    onPlay: (tracks: Track[], startIndex?: number) => void;
    onAddToQueue: (track: Track) => void;
    onDelete?: (trackId: string, trackTitle: string) => void;
    isLoading?: boolean;
}

interface SongRowProps {
    track: Track;
    index: number;
    isCurrentlyPlaying: boolean;
    isSounding: boolean;
    onPlayTrack: (track: Track, index: number, gesture?: "press" | "double") => void;
    onAddToQueue: (track: Track) => void;
    onShowAddToPlaylist: (trackId: string) => void;
    onDelete?: (trackId: string, trackTitle: string) => void;
    menuOpen: boolean;
    onShowMenu: (track: Track, button: HTMLButtonElement) => void;
}

const COLUMNS =
    "grid-cols-[40px_minmax(0,1fr)_auto] md:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_200px]";

const rowButton =
    "w-10 h-10 rounded-lg flex items-center justify-center text-[var(--text-secondary)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-all duration-150 border border-transparent touch-reveal";
const neutralButton = `${rowButton} hover:text-white hover:bg-white/10 hover:border-white/20`;
const dangerButton = `${rowButton} hover:text-danger hover:bg-danger/10 hover:border-danger/30`;

const SongRow = memo(
    function SongRow({
        track,
        index,
        isCurrentlyPlaying,
        isSounding,
        onPlayTrack,
        onAddToQueue,
        onShowAddToPlaylist,
        onDelete,
        menuOpen,
        onShowMenu,
    }: SongRowProps) {
        const doubleTapProps = useDoubleTap(() => onPlayTrack(track, index, "double"));
        const displayTrackNumber =
            typeof track.trackNumber === "number"
                ? track.trackNumber
                : index + 1;
        const displayDiscNumber =
            typeof track.discNumber === "number" ? track.discNumber : null;
        const displayTrackLabel =
            displayDiscNumber && displayDiscNumber > 1
                ? `${displayDiscNumber}-${String(displayTrackNumber).padStart(2, "0")}`
                : displayTrackNumber;
        return (
            <TrackRow
                {...doubleTapProps}
                rowProps={{ "data-track-index": index }}
                style={{ "--i": index } as React.CSSProperties}
                className="px-4 animate-rise [animation-delay:calc(var(--i)*var(--stagger))]"
                columns={COLUMNS}
                index={index}
                trackNumber={displayTrackLabel}
                current={isCurrentlyPlaying}
                playing={isSounding}
                onPlay={() => onPlayTrack(track, index)}
                title={shownTitle(track)}
                subtitle={track.album?.artist?.name}
                coverUrl={track.album?.coverArt ? api.getCoverArtUrl(track.album.coverArt, 80) : null}
                extras={[track.album?.title]}
                actions={
                    <>
                        {/* A phone has no room for three buttons beside the title: one ⋯ opens them in a sheet. */}
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                onShowMenu(track, e.currentTarget);
                            }}
                            className={`${neutralButton} md:hidden`}
                            aria-label={`more for ${shownTitle(track)}`}
                            aria-haspopup="dialog"
                            aria-expanded={menuOpen}
                        >
                            <Ellipsis className="w-4 h-4" />
                        </button>
                        <div className="hidden md:flex items-center gap-2">
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onAddToQueue(track);
                                }}
                                className={neutralButton}
                                title="add to queue"
                            >
                                <ListPlus className="w-4 h-4" />
                            </button>
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onShowAddToPlaylist(track.id);
                                }}
                                className={neutralButton}
                                title="add to playlist"
                            >
                                <Plus className="w-4 h-4" />
                            </button>
                            {onDelete && (
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onDelete(track.id, shownTitle(track));
                                    }}
                                    className={dangerButton}
                                    title="delete track"
                                >
                                    <Trash2 className="w-4 h-4" />
                                </button>
                            )}
                        </div>
                    </>
                }
                duration={track.duration}
            />
        );
    },
    // The handlers are stable, so a row draws again only when something it shows changes.
    (prevProps, nextProps) => {
        return (
            prevProps.track === nextProps.track &&
            prevProps.isCurrentlyPlaying === nextProps.isCurrentlyPlaying &&
            prevProps.isSounding === nextProps.isSounding &&
            prevProps.index === nextProps.index &&
            prevProps.onPlayTrack === nextProps.onPlayTrack &&
            prevProps.onAddToQueue === nextProps.onAddToQueue &&
            prevProps.onShowAddToPlaylist === nextProps.onShowAddToPlaylist &&
            prevProps.onDelete === nextProps.onDelete &&
            prevProps.menuOpen === nextProps.menuOpen &&
            prevProps.onShowMenu === nextProps.onShowMenu
        );
    },
);

export function TracksList({
    tracks,
    onPlay,
    onAddToQueue,
    onDelete,
    isLoading = false,
}: TracksListProps) {
    const { currentTrack } = useCurrentMedia();
    const currentTrackId = currentTrack?.id;
    const { isPlaying, playRow } = usePlayRow();

    // Rows are memoised, so what a row calls on a press must not be a copy from an older render: that one would play
    // the list as it was then, not as it is now. These handlers never change and read the latest list, current song,
    // callbacks and `playRow` from a ref.
    const latest = useLatest({ tracks, currentTrackId, onPlay, onAddToQueue, onDelete, playRow });
    // The song that is current pauses or resumes; any other starts the list from it.
    const handlePlayTrack = useCallback((track: Track, index: number, gesture?: "press" | "double") => {
        const { tracks: list, currentTrackId: current, onPlay: play, playRow: row } = latest.current;
        row(current === track.id, () => play(list, index), gesture);
    }, [latest]);
    const handleAddToQueue = useCallback((track: Track) => latest.current.onAddToQueue(track), [latest]);
    // A row shows its delete button only when the list can delete, so it gets this handler only then.
    const handleDelete = useCallback((id: string, title: string) => latest.current.onDelete?.(id, title), [latest]);
    const canDelete = onDelete !== undefined;
    const [showPlaylistSelector, setShowPlaylistSelector] = useState(false);
    const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);

    const handleShowAddToPlaylist = useCallback((trackId: string) => {
        setSelectedTrackId(trackId);
        setShowPlaylistSelector(true);
    }, []);

    const [menuTrack, setMenuTrack] = useState<Track | null>(null);
    const menuButtonRef = useRef<HTMLButtonElement | null>(null);
    const handleShowMenu = useCallback((track: Track, button: HTMLButtonElement) => {
        menuButtonRef.current = button;
        setMenuTrack((open) => (open?.id === track.id ? null : track));
    }, []);
    const handleMenuChoice = useCallback((choice: MenuChoice, track: Track) => {
        if (choice === "queue") latest.current.onAddToQueue(track);
        else if (choice === "playlist") handleShowAddToPlaylist(track.id);
        else if (choice === "delete") latest.current.onDelete?.(track.id, shownTitle(track));
    }, [latest, handleShowAddToPlaylist]);

    if (isLoading || tracks.length === 0) {
        return <LibraryListStatus isLoading={isLoading} icon={<AudioLines className="w-12 h-12" />} emptyTitle="No songs yet" />;
    }

    return (
        <>
            <div className={`grid ${COLUMNS} gap-4 px-3.5 py-3 bg-[var(--bg-primary)] border-2 border-white/10 rounded-lg mb-2`}>
                <div className="text-center text-xs font-semibold text-[var(--text-muted)]">#</div>
                <div className="text-xs font-semibold text-[var(--text-muted)]">Title</div>
                <div className="hidden md:block text-xs font-semibold text-[var(--text-muted)]">Album</div>
                <div className="text-right text-xs font-semibold text-[var(--text-muted)]">Duration</div>
            </div>

            <div data-tv-section="library-tracks" className="space-y-1" style={cascadeStyle(tracks.length)}>
                {tracks.map((track, index) => {
                    const isCurrentlyPlaying = currentTrackId === track.id;
                    return (
                        <SongRow
                            key={track.id}
                            track={track}
                            index={index}
                            isCurrentlyPlaying={isCurrentlyPlaying}
                            isSounding={isCurrentlyPlaying && isPlaying}
                            onPlayTrack={handlePlayTrack}
                            onAddToQueue={handleAddToQueue}
                            onShowAddToPlaylist={handleShowAddToPlaylist}
                            onDelete={canDelete ? handleDelete : undefined}
                            menuOpen={menuTrack?.id === track.id}
                            onShowMenu={handleShowMenu}
                        />
                    );
                })}
            </div>

            {menuTrack && (
                <SongMenu
                    track={menuTrack}
                    anchorRef={menuButtonRef}
                    canDelete={canDelete}
                    onClose={() => setMenuTrack(null)}
                    onChoose={handleMenuChoice}
                />
            )}

            <PlaylistSelector
                isOpen={showPlaylistSelector}
                onClose={() => {
                    setShowPlaylistSelector(false);
                    setSelectedTrackId(null);
                }}
                trackIds={selectedTrackId ? [selectedTrackId] : []}
                onAdded={() => setSelectedTrackId(null)}
            />
        </>
    );
}

type MenuChoice = "queue" | "playlist" | "delete";

interface SongMenuProps {
    track: Track;
    anchorRef: React.RefObject<HTMLButtonElement | null>;
    canDelete: boolean;
    onClose: () => void;
    onChoose: (choice: MenuChoice, track: Track) => void;
}

const MENU_ITEM =
    "flex min-h-[44px] w-full items-center gap-3 rounded-lg px-3 text-left text-sm text-[var(--text-primary)] hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand";

/** A phone row's ⋯ sheet: the row's three buttons along the bottom edge. Portalled: the page animates a transform. */
function SongMenu({ track, anchorRef, canDelete, onClose, onChoose }: SongMenuProps) {
    const sheetRef = useRef<HTMLDivElement>(null);
    // The scrim is inside the dialog's element and closes on its click, so the click after a tap outside lands on the
    // scrim, not on the row or the ⋯ button under it.
    useDialog(sheetRef, true, onClose, { anchorRef });
    useEffect(() => {
        // A window widened past a phone's shows the row's own buttons, so the sheet goes.
        const wide = window.matchMedia?.("(min-width: 768px)");
        const onWide = () => {
            if (wide?.matches) onClose();
        };
        wide?.addEventListener?.("change", onWide);
        return () => wide?.removeEventListener?.("change", onWide);
    }, [onClose]);
    const title = shownTitle(track);
    const choose = (choice: MenuChoice) => () => {
        onClose();
        onChoose(choice, track);
    };

    return createPortal(
        <div ref={sheetRef}>
            <div
                aria-hidden
                data-testid="song-menu-scrim"
                onClick={onClose}
                className="fixed inset-0 z-(--z-dropdown) bg-black/50 animate-fade-in"
            />
            <div
                role="dialog"
                aria-modal
                aria-label={title}
                className="fixed inset-x-0 bottom-0 z-(--z-dropdown) flex flex-col gap-1 rounded-t-2xl border border-b-0 border-[var(--border-subtle)] bg-[var(--bg-secondary)] px-2 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] animate-panel-up"
            >
                <p className="truncate px-3 pb-1 text-xs text-[var(--text-muted)]">{title}</p>
                <button type="button" className={MENU_ITEM} onClick={choose("queue")}>
                    <ListPlus className="h-4 w-4" /> add to queue
                </button>
                <button type="button" className={MENU_ITEM} onClick={choose("playlist")}>
                    <Plus className="h-4 w-4" /> add to playlist
                </button>
                {canDelete && (
                    <button
                        type="button"
                        className={`${MENU_ITEM} text-danger hover:bg-danger/10`}
                        onClick={choose("delete")}
                    >
                        <Trash2 className="h-4 w-4" /> delete
                    </button>
                )}
            </div>
        </div>,
        document.body,
    );
}
