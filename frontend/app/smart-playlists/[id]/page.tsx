"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, ListFilter, Pencil, Play, Shuffle, Trash2, Pause } from "lucide-react";
import { CachedImage } from "@/components/ui/CachedImage";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { CoverArt } from "@/components/cards/MediaCard";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import { PageMessage } from "@/components/ui/PageMessage";
import { Pagination } from "@/components/ui/Pagination";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { buttonClass } from "@/components/ui/Button";
import { api, type ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { notify } from "@/lib/notify";
import { pathFor } from "@/lib/paths";
import { playablePlaylist } from "@/lib/playlist-track";
import { queueSource, useQueueFrom } from "@/lib/queue-source";
import { shuffleArray } from "@/lib/shuffle";
import { useAudioControls, useAudioPlayback } from "@/lib/audio-context";
import { usePlayRow } from "@/hooks/usePlayRow";
import { mosaicCovers } from "@/features/playlist/coverMosaic";
import {
    useAlbumNames,
    useArtistNames,
    useDeleteSmartPlaylist,
    useGenreOptions,
    useSmartPlaylistItemsQuery,
    useSmartPlaylistQuery,
} from "@/features/smart-playlists/hooks";
import { asEntries, SmartTrackList } from "@/features/smart-playlists/components/SmartTrackList";
import { describeTree } from "@/features/smart-playlists/rules";
import { fieldDef, sortFieldLabel, type FieldType, type RuleNode, type SmartPlaylist, type SmartTrack } from "@/features/smart-playlists/types";
import { fetchSmartPlaylistResult } from "@/features/smart-playlists/playback";

/** Songs per page of the result. */
const PAGE_SIZE = 100;

/** The ids a rule names of one kind (artist or album): the ones the summary resolves to names. */
function idsIn(node: RuleNode, type: FieldType): string[] {
    if (node.kind === "group") return node.children.flatMap((child) => idsIn(child, type));
    return fieldDef(node.field).type === type && typeof node.value === "string" ? [node.value] : [];
}

/** The rules of a saved playlist in words, with artist and album ids shown as their names. */
function RuleSummary({ playlist }: { playlist: SmartPlaylist }) {
    const { data: genres = [] } = useGenreOptions();
    const artistIds = useMemo(() => [...new Set(idsIn(playlist.rules.root, "artist"))], [playlist]);
    const albumIds = useMemo(() => [...new Set(idsIn(playlist.rules.root, "album"))], [playlist]);
    const artistQueries = useArtistNames(artistIds);
    const albumQueries = useAlbumNames(albumIds);

    const lines = useMemo(() => {
        const resolved = [...artistQueries, ...albumQueries].flatMap((query) => (query.data ? [query.data] : []));
        const names = new Map([...resolved, ...genres].map((option) => [option.value, option.label]));
        return describeTree(playlist.rules.root, (field, value) => {
            const type = fieldDef(field).type;
            return type === "artist" || type === "album" ? (names.get(value) ?? value) : value;
        });
    }, [playlist, artistQueries, albumQueries, genres]);

    return (
        <ul className="flex flex-wrap items-center gap-2">
            {lines.map((line, index) => (
                <li
                    key={index}
                    className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-xs text-[var(--text-secondary)]"
                >
                    {line}
                </li>
            ))}
        </ul>
    );
}

export default function SmartPlaylistPage() {
    const params = useParams();
    const router = useRouter();
    const id = params.id as string;
    const [page, setPage] = useState(0);
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
    const [gathering, setGathering] = useState(false);

    const { playTracks } = useAudioControls();
    const { isPlaying } = useAudioPlayback();
    const { playRow } = usePlayRow();

    const playlistQuery = useSmartPlaylistQuery(id);
    const playlist = playlistQuery.data;
    const itemsQuery = useSmartPlaylistItemsQuery(id, page * PAGE_SIZE, PAGE_SIZE);
    const deletePlaylist = useDeleteSmartPlaylist();

    const tracks = useMemo(() => itemsQuery.data?.tracks ?? [], [itemsQuery.data]);
    const total = itemsQuery.data?.total ?? 0;

    const source = queueSource.smart(id);
    const isThisCurrent = useQueueFrom(source);

    const coverUrls = useMemo(
        () => mosaicCovers(tracks.map((track) => track.album?.coverArt)),
        [tracks],
    );

    /** The whole result, gathered page by page before anything plays from it. */
    const withResult = async (apply: (result: SmartTrack[]) => void) => {
        setGathering(true);
        try {
            apply(await fetchSmartPlaylistResult(id));
        } catch (error) {
            console.error("Failed to load smart playlist result:", error);
            notify.error("couldn't load the smart playlist's songs");
        } finally {
            setGathering(false);
        }
    };

    const handlePlayAll = () => {
        if (total === 0 || gathering) return;
        // This result pauses or resumes where it is; otherwise the button starts it.
        playRow(isThisCurrent, () => {
            void withResult((result) => {
                const queue = playablePlaylist(asEntries(result));
                if (queue) playTracks(queue.tracks, 0, { source });
            });
        });
    };

    const handlePlayRow = (index: number, isCurrent: boolean) => {
        if (gathering) return;
        // On the row that is playing the button pauses or resumes it; on another row it starts the result there.
        playRow(isCurrent, () => {
            void withResult((result) => {
                // The rows on screen and this gather are two evaluations of the same rules. The pressed song is
                // looked up by identity, so a result that moved since the page loaded (a random order re-rolled, a
                // listen recorded) still starts from the song the row shows; where that song left the result, no
                // other one is started in its place.
                const start = result.findIndex((track) => track.id === tracks[index]?.id);
                if (start < 0) {
                    notify.info("that song isn't in the result anymore");
                    return;
                }
                const queue = playablePlaylist(asEntries(result), start);
                if (queue) playTracks(queue.tracks, queue.start, { source });
            });
        });
    };

    const handleShuffle = () => {
        if (total === 0 || gathering) return;
        void withResult((result) => {
            const queue = playablePlaylist(asEntries(result));
            if (queue) playTracks(shuffleArray(queue.tracks), 0, { source });
        });
    };

    const handleDelete = async () => {
        try {
            await deletePlaylist.mutateAsync(id);
            router.push("/smart-playlists");
        } catch (error) {
            console.error("Failed to delete smart playlist:", error);
            notify.error("couldn't delete the smart playlist");
        }
    };

    if (playlistQuery.isLoading) {
        return <LoadingScreen />;
    }

    if (!playlist) {
        const notFound = (playlistQuery.error as ApiError | null)?.status === 404;
        return (
            <PageMessage
                icon={<ListFilter className="h-10 w-10" />}
                title={notFound ? "smart playlist not found" : "couldn't load the smart playlist"}
                description={notFound ? "Deleted or not yours." : undefined}
                action={{ label: "smart playlists", href: "/smart-playlists" }}
            />
        );
    }

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const heroImage = coverUrls.length > 0 ? api.getCoverArtUrl(coverUrls[0] as string, 500) : null;

    return (
        <div className="min-h-screen bg-gradient-to-b from-[#0a0a0a] to-black section-stack">
            <div className="relative">
                {heroImage && (
                    <div className="absolute inset-0 overflow-hidden">
                        <div className="absolute inset-0 scale-110 blur-md opacity-20">
                            <CachedImage src={heroImage} alt="" fill className="object-cover" priority />
                        </div>
                        <div className="absolute inset-0 bg-gradient-to-b from-transparent via-[#0a0a0a]/80 to-[#0a0a0a]" />
                    </div>
                )}

                <div className="relative page-shell pt-8 pb-6">
                    <Link
                        href="/smart-playlists"
                        className="mb-6 flex items-center gap-2 text-xs tabular-nums text-[var(--text-muted)] transition-colors hover:text-white"
                    >
                        <ArrowLeft className="h-3.5 w-3.5" />
                        smart playlists
                    </Link>

                    <div className="mb-4 flex items-center gap-2">
                        <div className="h-1.5 w-1.5 rounded-full bg-type-track" />
                        <span className="t-eyebrow">smart playlist</span>
                    </div>

                    <div className="flex items-end gap-6">
                        <div className="relative flex h-[140px] w-[140px] shrink-0 items-center justify-center overflow-hidden rounded-lg border-2 border-white/10 bg-[var(--bg-primary)] md:h-[192px] md:w-[192px]">
                            <CoverArt
                                key={id}
                                imageUrl={coverUrls.map((url) => api.getCoverArtUrl(url, 300))}
                                title=""
                                sizes="192px"
                                FallbackIcon={ListFilter}
                            />
                        </div>

                        <div className="min-w-0 flex-1 pb-1">
                            <h1 className="mb-2 line-clamp-2 text-2xl font-bold leading-tight tracking-tight text-white md:text-4xl lg:text-5xl">
                                {playlist.name}
                            </h1>
                            {playlist.description && (
                                <p className="mb-2 text-sm text-[var(--text-secondary)]">{playlist.description}</p>
                            )}
                            <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums text-[var(--text-secondary)]">
                                <span>{plural(total, "song")}</span>
                                <span className="text-[var(--text-muted)]">|</span>
                                <span>
                                    {(playlist.sortField ?? "title") === "random"
                                        ? "random order"
                                        : `by ${sortFieldLabel(playlist.sortField ?? "title")}, ${
                                              playlist.sortDir === "asc" ? "ascending" : "descending"
                                          }`}
                                </span>
                                <span className="text-[var(--text-muted)]">|</span>
                                <span>{playlist.limit === null ? "no limit" : `up to ${playlist.limit}`}</span>
                            </div>
                            <div className="mt-3">
                                <RuleSummary playlist={playlist} />
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div className="relative page-shell py-4">
                <div className="flex items-center gap-4">
                    <button
                        onClick={handlePlayAll}
                        disabled={total === 0 || gathering}
                        // Named by what pressing does: pause what sounds, resume what is paused, else start the result.
                        aria-label={!isThisCurrent ? "play all" : isPlaying ? "pause" : "resume"}
                        className="flex h-12 w-12 items-center justify-center rounded-lg bg-brand transition-all hover:scale-105 hover:bg-brand-hover disabled:opacity-50"
                    >
                        {isThisCurrent && isPlaying ? (
                            <Pause className="h-5 w-5 fill-current text-black" />
                        ) : (
                            <Play className="ml-0.5 h-5 w-5 fill-current text-black" />
                        )}
                    </button>

                    {total > 1 && (
                        <button
                            onClick={handleShuffle}
                            disabled={gathering}
                            aria-label="shuffle play"
                            title="shuffle play"
                            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] transition-all hover:bg-white/10 hover:text-white"
                        >
                            <Shuffle className="h-5 w-5" />
                        </button>
                    )}

                    <div className="flex-1" />

                    <Link
                        href={pathFor("/smart-playlists", id, "edit")}
                        aria-label="edit smart playlist"
                        title="edit smart playlist"
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] transition-all hover:bg-white/10 hover:text-white"
                    >
                        <Pencil className="h-5 w-5" />
                    </Link>
                    <button
                        onClick={() => setShowDeleteConfirm(true)}
                        aria-label="delete smart playlist"
                        title="delete smart playlist"
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] transition-all hover:text-danger-light"
                    >
                        <Trash2 className="h-5 w-5" />
                    </button>
                </div>
            </div>

            <div className="relative page-shell page-end">
                {itemsQuery.isError ? (
                    <div className="rounded-lg border border-danger/20 bg-danger/10 px-4 py-3">
                        <p className="text-xs text-danger-light">couldn&apos;t load the matching songs</p>
                        <button
                            type="button"
                            onClick={() => itemsQuery.refetch()}
                            className="mt-1 rounded text-xs text-[var(--text-secondary)] transition-colors hover:text-white"
                        >
                            try again
                        </button>
                    </div>
                ) : itemsQuery.isLoading ? (
                    <div className="space-y-2" aria-hidden="true">
                        {[1, 2, 3, 4, 5].map((i) => (
                            <div key={i} className="flex animate-pulse items-center gap-3 px-2 py-2">
                                <div className="h-8 w-8 rounded bg-white/[0.05]" />
                                <div className="h-10 w-10 rounded-lg bg-white/[0.05]" />
                                <div className="h-2.5 flex-1 rounded bg-white/[0.05]" />
                            </div>
                        ))}
                    </div>
                ) : total === 0 ? (
                    <div className="rounded-lg border-2 border-white/10 bg-gradient-to-br from-[#0f0f0f] to-[#0a0a0a] p-12">
                        <div className="flex flex-col items-center text-center">
                            <div className="mb-6 flex h-16 w-16 items-center justify-center rounded-lg border border-white/10 bg-white/5">
                                <ListFilter className="h-8 w-8 text-white/10" />
                            </div>
                            <h3 className="mb-2 text-2xl font-bold tracking-tight text-white">nothing matches yet</h3>
                            <p className="text-xs text-[var(--text-muted)]">
                                the rules pick no songs from the library right now
                            </p>
                            <Link
                                href={pathFor("/smart-playlists", id, "edit")}
                                className={cn(buttonClass("secondary", "sm"), "mt-6")}
                            >
                                edit the rules
                            </Link>
                        </div>
                    </div>
                ) : (
                    <div>
                        <SectionHeader type="track" title="tracks" count={total} />
                        <div
                            className={cn(
                                "overflow-hidden rounded-lg border border-white/10 bg-white/[0.02] py-1",
                                itemsQuery.isFetching && "opacity-70",
                            )}
                        >
                            <SmartTrackList
                                tracks={tracks}
                                source={source}
                                onPlayRow={handlePlayRow}
                            />
                        </div>
                        <Pagination
                            currentPage={page + 1}
                            totalPages={totalPages}
                            onPageChange={(next) => setPage(next - 1)}
                            disabled={itemsQuery.isFetching}
                            label="songs"
                        />
                    </div>
                )}
            </div>

            <ConfirmDialog
                isOpen={showDeleteConfirm}
                onClose={() => setShowDeleteConfirm(false)}
                onConfirm={handleDelete}
                title="delete smart playlist?"
                message={`are you sure you want to delete "${playlist.name}"? the songs it matches stay in your library.`}
                confirmText="delete"
                cancelText="cancel"
                variant="danger"
                busy={deletePlaylist.isPending}
            />
        </div>
    );
}
