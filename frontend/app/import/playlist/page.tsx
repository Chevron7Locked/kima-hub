"use client";

import { pathFor } from "@/lib/paths";
import { usePublicConfig } from "@/hooks/useQueries";
import { NumberedRow } from "@/components/ui/NumberedRow";
import { Disclosure } from "@/components/ui/Disclosure";
import { ACQUIRE_LOCKED } from "@/lib/acquire";
import { useState, useEffect, useRef, Suspense, type CSSProperties } from "react";
import { formatTime, plural } from "@/lib/format";
import { useRouter, useSearchParams } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import {
    ArrowLeft,
    Check,
    X,
    Download,
    ExternalLink,
    Zap,
} from "lucide-react";
import { api, importRefusal, type QuickImportReply } from "@/lib/api";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import { notify } from "@/lib/notify";
import { Button } from "@/components/ui/Button";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import { CachedImage } from "@/components/ui/CachedImage";

interface SpotifyTrack {
    spotifyId: string;
    title: string;
    artist: string;
    artistId: string;
    album: string;
    albumId: string;
    isrc: string | null;
    durationMs: number;
    trackNumber: number;
    previewUrl: string | null;
    coverUrl: string | null;
}

interface MatchedTrack {
    spotifyTrack: SpotifyTrack;
    localTrack: {
        id: string;
        title: string;
        albumId: string;
        albumTitle: string;
        artistName: string;
    } | null;
    matchType: "exact" | "fuzzy" | "none";
    matchConfidence: number;
}

interface AlbumToDownload {
    spotifyAlbumId: string;
    albumName: string;
    artistName: string;
    artistMbid: string | null;
    albumMbid: string | null;
    coverUrl: string | null;
    trackCount: number;
    tracksNeeded: SpotifyTrack[];
    // False when no source can fetch it: no MusicBrainz match and no Soulseek. Missing on older previews.
    downloadable?: boolean;
}

// An album with no `downloadable` mark is downloadable.
const canDownload = (album: AlbumToDownload) => album.downloadable !== false;

/** The row indexes of the albums a source can fetch, as the album checkboxes key them. */
const downloadableAlbumKeys = (albums: AlbumToDownload[]) =>
    albums.flatMap((a, i) => (canDownload(a) ? [String(i)] : []));

interface ImportPreview {
    playlist: {
        id: string;
        name: string;
        description: string | null;
        owner: string;
        imageUrl: string | null;
        trackCount: number;
    };
    matchedTracks: MatchedTrack[];
    albumsToDownload: AlbumToDownload[];
    summary: {
        total: number;
        inLibrary: number;
        downloadable: number;
    };
}

interface ImportJob {
    id: string;
    status:
        | "pending"
        | "fetching"
        | "downloading"
        | "scanning"
        | "creating_playlist"
        | "matching_tracks"
        | "completed"
        | "failed"
        | "cancelled";
    progress: number;
    albumsTotal: number;
    albumsCompleted: number;
    tracksMatched: number;
    tracksTotal: number;
    tracksDownloadable: number;
    createdPlaylistId: string | null;
    error: string | null;
}

type Step = "input" | "previewing" | "preview" | "importing" | "complete";

const TERMINAL_IMPORT_STATUSES = ["completed", "failed", "cancelled"];

const pendingImportJob = (id: string, totals: Partial<ImportJob> = {}): ImportJob => ({
    id,
    status: "pending",
    progress: 0,
    albumsTotal: 0,
    albumsCompleted: 0,
    tracksMatched: 0,
    tracksTotal: 0,
    tracksDownloadable: 0,
    createdPlaylistId: null,
    error: null,
    ...totals,
});

function ImportPlaylistPageContent() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const queryClient = useQueryClient();
    const hasAutoFetched = useRef(false);

    const [step, setStep] = useState<Step>("input");
    const [url, setUrl] = useState("");
    const [isLoading, setIsLoading] = useState(false);
    const [previewJobId, setPreviewJobId] = useState<string | null>(null);
    const [preview, setPreview] = useState<ImportPreview | null>(null);
    const { canAcquire, settled: permissionKnown } = usePublicConfig();
    const [selectedAlbums, setSelectedAlbums] = useState<Set<string>>(
        new Set()
    );
    // The albums the import downloads: the server merges editions sharing an id, so each id counts once. Someone who
    // may not start downloads imports only what the library has.
    const downloadIds = canAcquire && preview
        ? [...new Set(Array.from(selectedAlbums, (idx) => {
            const album = preview.albumsToDownload[Number(idx)];
            return album?.albumMbid || album?.spotifyAlbumId || idx;
        }))]
        : [];
    const albumCount = downloadIds.length;
    // The songs a source can fetch; `summary.downloadable` counts every song the library lacks.
    const songsToDownload = preview
        ? preview.albumsToDownload.filter(canDownload).reduce((sum, a) => sum + a.tracksNeeded.length, 0)
        : 0;
    const [playlistName, setPlaylistName] = useState("");
    const [importJob, setImportJob] = useState<ImportJob | null>(null);
    // Why the server refused to start the import, shown under the button that started it (its tray row says it too).
    const [startRefusal, setStartRefusal] = useState<string | null>(null);
    const [refreshStatusMessage, setRefreshStatusMessage] = useState<
        string | null
    >(null);
    const [expandedSection, setExpandedSection] = useState<
        "matched" | "download" | null
    >("matched");

    // Pre-fill URL from query params and reconnect to active import if one exists
    useEffect(() => {
        const urlParam = searchParams.get("url");
        if (urlParam && !hasAutoFetched.current) {
            hasAutoFetched.current = true;
            setUrl(urlParam);

            // Check if there's already an active import for this URL
            let normalizedPath: string;
            try {
                normalizedPath = new URL(urlParam).host + new URL(urlParam).pathname.replace(/\/+$/, "");
            } catch {
                normalizedPath = urlParam;
            }

            (async () => {
                try {
                    const jobs = await api.get<Array<{
                        id: string; status: string; sourceUrl: string | null;
                        playlistName: string; progress: number; albumsTotal: number;
                        albumsCompleted: number; tracksMatched: number; tracksTotal: number;
                        tracksDownloadable: number; createdPlaylistId: string | null; error: string | null;
                    }>>("/spotify/imports");
                    const activeStatuses = ["pending", "fetching", "downloading", "scanning", "creating_playlist", "matching_tracks"];
                    const activeJob = jobs.find(
                        (j) => activeStatuses.includes(j.status) && j.sourceUrl === normalizedPath,
                    );
                    if (activeJob) {
                        setImportJob({
                            id: activeJob.id,
                            status: activeJob.status as ImportJob["status"],
                            progress: activeJob.progress,
                            albumsTotal: activeJob.albumsTotal,
                            albumsCompleted: activeJob.albumsCompleted,
                            tracksMatched: activeJob.tracksMatched,
                            tracksTotal: activeJob.tracksTotal,
                            tracksDownloadable: activeJob.tracksDownloadable,
                            createdPlaylistId: activeJob.createdPlaylistId,
                            error: activeJob.error,
                        });
                        setPlaylistName(activeJob.playlistName);
                        setStep("importing");
                    }
                } catch {
                    // If fetch fails, just show the input form with pre-filled URL
                }
            })();
        }
    }, [searchParams]);

    // Preview status — SSE is primary delivery, HTTP poll is fallback for reconnects.
    // If SSE already populated the cache, the poll sees the terminal status and stops.
    type PreviewStatus = { status: string; preview?: ImportPreview; error?: string; phase?: string; message?: string };
    const { data: ssePreviewStatus } = useQuery<PreviewStatus | null>({
        queryKey: ["preview-status", previewJobId],
        queryFn: async () => {
            // Return cache immediately if SSE already delivered a terminal result
            const cached = queryClient.getQueryData<PreviewStatus>(["preview-status", previewJobId]);
            if (cached && cached.status !== "running") return cached;
            // Otherwise poll the backend (handles SSE reconnect gap)
            return api.get<PreviewStatus>(pathFor("/spotify/preview", String(previewJobId)));
        },
        enabled: !!previewJobId && step === "previewing",
        // Poll every 3s while pending/running; stop once terminal
        refetchInterval: (query) => {
            const d = query.state.data;
            if (!d || d.status === "pending" || d.status === "running") return 3000;
            return false;
        },
        staleTime: Infinity,
        refetchOnWindowFocus: false,
    });

    // React to SSE-driven preview completion (adjusted during render when the status changes)
    const [lastPreviewStatus, setLastPreviewStatus] = useState(ssePreviewStatus);
    const [failedPreview, setFailedPreview] = useState<PreviewStatus | null>(null);
    if (ssePreviewStatus !== lastPreviewStatus) {
        setLastPreviewStatus(ssePreviewStatus);
        if (ssePreviewStatus && step === "previewing") {
            if (ssePreviewStatus.status === "completed" && ssePreviewStatus.preview) {
                const result = ssePreviewStatus.preview;
                setPreview(result);
                setPlaylistName(result.playlist.name);
                setSelectedAlbums(new Set(downloadableAlbumKeys(result.albumsToDownload)));
                setStep("preview");
            } else if (ssePreviewStatus.status === "failed") {
                setFailedPreview(ssePreviewStatus);
                setStep("input");
                setPreviewJobId(null);
            }
        }
    }

    useEffect(() => {
        if (failedPreview) {
            notify.error("failed to generate preview", { message: failedPreview.error ?? undefined });
        }
    }, [failedPreview]);

    // Import status: SSE populates cache, HTTP polls as fallback (mirrors preview-status pattern)
    const { data: sseImportStatus } = useQuery<(ImportJob & { jobId?: string }) | null>({
        queryKey: ["import-status", importJob?.id],
        queryFn: async () => {
            const cached = queryClient.getQueryData<ImportJob & { jobId?: string }>(["import-status", importJob?.id]);
            if (cached && TERMINAL_IMPORT_STATUSES.includes(cached.status)) return cached;
            if (!importJob?.id) return null;
            return api.get<ImportJob & { jobId?: string }>(pathFor("/spotify/import", importJob.id, "status"));
        },
        enabled: !!importJob && !TERMINAL_IMPORT_STATUSES.includes(importJob.status),
        refetchInterval: (query) => {
            const d = query.state.data;
            if (d && TERMINAL_IMPORT_STATUSES.includes(d.status)) return false;
            return 3000;
        },
        staleTime: Infinity,
        refetchOnWindowFocus: false,
    });

    // React to SSE-driven import status changes (adjusted during render when the status changes)
    const [lastImportStatus, setLastImportStatus] = useState(sseImportStatus);
    if (sseImportStatus !== lastImportStatus) {
        setLastImportStatus(sseImportStatus);
        if (sseImportStatus && importJob) {
            const updated: ImportJob = {
                ...importJob,
                status: sseImportStatus.status,
                progress: sseImportStatus.progress ?? importJob.progress,
                albumsTotal: sseImportStatus.albumsTotal ?? importJob.albumsTotal,
                albumsCompleted: sseImportStatus.albumsCompleted ?? importJob.albumsCompleted,
                tracksMatched: sseImportStatus.tracksMatched ?? importJob.tracksMatched,
                tracksDownloadable: sseImportStatus.tracksDownloadable ?? importJob.tracksDownloadable,
                createdPlaylistId: sseImportStatus.createdPlaylistId ?? importJob.createdPlaylistId,
                error: sseImportStatus.error ?? importJob.error,
            };
            setImportJob(updated);

            if (TERMINAL_IMPORT_STATUSES.includes(updated.status)) {
                setStep("complete");
            }
        }
    }

    // One loading flag and one failure notice for every way an import starts.
    const startWithLoading = async (failureTitle: string, start: () => Promise<void>) => {
        setIsLoading(true);
        try {
            await start();
        } catch (err) {
            notify.error(failureTitle, {
                message: err instanceof Error ? err.message : undefined,
            });
        } finally {
            setIsLoading(false);
        }
    };

    // The preview answers with a job id; the finished preview arrives over the event stream.
    const handleFetchPreview = async () => {
        if (!url.trim()) return;

        setStartRefusal(null);
        await startWithLoading("failed to start preview", async () => {
            const { jobId } = await api.post<{ jobId: string }>(
                "/spotify/preview/start",
                { url }
            );
            setPreviewJobId(jobId);
            setStep("previewing");
        });
    };

    const handleQuickImport = async () => {
        if (!url.trim()) return;

        setStartRefusal(null);
        await startWithLoading("failed to start import", async () => {
            const reply = await api.post<QuickImportReply>("/spotify/import/quick", { url });
            // As in handleStartImport: the server failed it before queuing and told the tray.
            const refusal = importRefusal(reply);
            if (refusal) {
                setStartRefusal(refusal);
                return;
            }

            setImportJob(pendingImportJob(reply.jobId));
            setStep("importing");
        });
    };

    const handleStartImport = async () => {
        if (!preview) return;

        setRefreshStatusMessage(null);
        setStartRefusal(null);
        await startWithLoading("failed to start import", async () => {
            const response = await api.post<{
                jobId: string; status: string; message?: string; albumsTotal: number; tracksDownloadable: number;
            }>(
                "/spotify/import",
                {
                    spotifyPlaylistId: preview.playlist.id,
                    url,
                    playlistName: playlistName || preview.playlist.name,
                    albumMbidsToDownload: downloadIds,
                    previewJobId: previewJobId ?? undefined,
                }
            );

            // The server failed the import before queuing it and told the tray: say why here, and follow nothing.
            const refusal = importRefusal(response);
            if (refusal) {
                setStartRefusal(refusal);
                return;
            }

            setImportJob(pendingImportJob(response.jobId, {
                albumsTotal: response.albumsTotal,
                tracksMatched: preview.summary.inLibrary,
                tracksTotal: preview.summary.total,
                tracksDownloadable: response.tracksDownloadable,
            }));
            setStep("importing");
        });
    };

    const toggleAlbum = (albumMbid: string) => {
        setSelectedAlbums((prev) => {
            const next = new Set(prev);
            if (next.has(albumMbid)) {
                next.delete(albumMbid);
            } else {
                next.add(albumMbid);
            }
            return next;
        });
    };

    const toggleAllAlbums = () => {
        if (!preview) return;

        const allAlbumIds = downloadableAlbumKeys(preview.albumsToDownload);

        if (selectedAlbums.size === allAlbumIds.length) {
            setSelectedAlbums(new Set());
        } else {
            setSelectedAlbums(new Set(allAlbumIds));
        }
    };

    const [isCancelling, setIsCancelling] = useState(false);
    const handleCancelImport = async () => {
        if (!importJob) return;

        setIsCancelling(true);
        try {
            const cancelResult = await api.post<{
                message: string;
                playlistId: string | null;
                tracksMatched: number;
            }>(pathFor("/spotify/import", importJob.id, "cancel"), {});

            setImportJob((prev) =>
                prev
                    ? {
                          ...prev,
                          status: "cancelled",
                          createdPlaylistId: cancelResult.playlistId ?? null,
                          tracksMatched: cancelResult.tracksMatched ?? 0,
                      }
                    : prev
            );
            setStep("complete");

            queryClient.invalidateQueries({ queryKey: ["notifications"] });
        } catch (err) {
            notify.error("failed to cancel import", {
                message: err instanceof Error ? err.message : undefined,
            });
        } finally {
            setIsCancelling(false);
        }
    };

    return (
        <div className="min-h-screen">
            <div className="max-w-3xl mx-auto px-6 pt-6 page-end">
                <div className="flex items-center gap-4 mb-6">
                    <Button variant="icon" onClick={() => router.back()} aria-label="back">
                        <ArrowLeft className="w-5 h-5" />
                    </Button>
                    <div>
                        <h1 className="t-page-title">
                            Import Playlist
                        </h1>
                        <p className="text-sm text-[var(--text-secondary)]">
                            Import from Spotify or Deezer
                        </p>
                    </div>
                </div>

                {step === "input" && (
                    <div className="mb-6 p-4 bg-white/5 rounded-lg border border-white/10">
                        <p className="text-sm text-[var(--text-primary)]">
                            Looking for playlists to import?{" "}
                            <Link
                                href="/browse/playlists"
                                className="text-brand hover:underline font-medium"
                            >
                                Browse Deezer playlists & radio stations →
                            </Link>
                        </p>
                    </div>
                )}

                {step === "input" && (
                    <div className="space-y-4">
                        <div>
                            <label htmlFor="playlist-url" className="block text-sm font-medium text-[var(--text-primary)] mb-2">
                                Playlist URL
                            </label>
                            <input
                                id="playlist-url"
                                type="text"
                                value={url}
                                onChange={(e) => { setUrl(e.target.value); setStartRefusal(null); }}
                                placeholder="https://www.deezer.com/playlist/... or https://open.spotify.com/playlist/..."
                                className="w-full bg-white/5 border border-white/10 rounded-lg px-4 py-3 text-white placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--color-brand)]/50 focus:border-[var(--color-brand)] transition-colors"
                                onKeyDown={(e) =>
                                    e.key === "Enter" && handleFetchPreview()
                                }
                            />
                            <p className="text-xs text-[var(--text-muted)] mt-2">
                                Paste a public{" "}
                                <span className="text-[var(--text-secondary)]">Deezer</span>{" "}
                                or{" "}
                                <span className="text-[var(--text-secondary)]">Spotify</span>{" "}
                                playlist URL
                            </p>
                        </div>
                        <div className="flex gap-3">
                            <Button
                                variant="secondary"
                                onClick={handleFetchPreview}
                                disabled={!url.trim()}
                                isLoading={isLoading}
                                className="flex-1"
                            >
                                {isLoading ? "Loading..." : "Preview First"}
                            </Button>
                            <Button
                                variant="primary"
                                onClick={handleQuickImport}
                                disabled={!url.trim()}
                                isLoading={isLoading}
                                className="flex-1"
                            >
                                {isLoading ? "Loading..." : (
                                    <>
                                        <Zap className="w-4 h-4" />
                                        Import Now
                                    </>
                                )}
                            </Button>
                        </div>
                        {startRefusal && (
                            <p role="alert" className="text-xs text-danger-light">{startRefusal}</p>
                        )}
                    </div>
                )}

                {step === "previewing" && (
                    <div className="text-center py-12">
                        <GradientSpinner size="lg" className="mx-auto mb-4" />
                        <h2 className="text-lg font-bold text-white mb-1">Analysing Playlist</h2>
                        <p className="text-[var(--text-secondary)] text-sm">
                            {ssePreviewStatus?.message || "Matching tracks to your library..."}
                        </p>
                    </div>
                )}

                {step === "preview" && preview && (
                    <div className="space-y-4">
                        <div className="flex items-start gap-4 p-4 bg-white/5 rounded-lg">
                            {preview.playlist.imageUrl ? (
                                <div className="art w-20 h-20 rounded-md">
                                    <CachedImage
                                        src={preview.playlist.imageUrl}
                                        alt={preview.playlist.name}
                                        fill
                                        sizes="80px"
                                        className="object-cover"
                                    />
                                </div>
                            ) : (
                                <div className="w-20 h-20 rounded-md bg-white/10 flex items-center justify-center">
                                    <Image
                                        src="/assets/images/SpotIcon.png"
                                        alt="spotify"
                                        width={32}
                                        height={32}
                                    />
                                </div>
                            )}
                            <div className="flex-1 min-w-0">
                                <h2 className="text-lg font-bold text-white truncate">
                                    {preview.playlist.name}
                                </h2>
                                <p className="text-sm text-[var(--text-secondary)]">
                                    {preview.playlist.owner} ·{" "}
                                    {plural(preview.playlist.trackCount, "song")}
                                </p>
                                {preview.playlist.description && (
                                    <p className="text-sm text-[var(--text-muted)] mt-1 line-clamp-1">
                                        {preview.playlist.description}
                                    </p>
                                )}
                            </div>
                            <a
                                href={
                                    url ||
                                    `https://open.spotify.com/playlist/${encodeURIComponent(preview.playlist.id)}`
                                }
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[var(--text-secondary)] hover:text-spotify transition-colors"
                            >
                                <ExternalLink className="w-4 h-4" />
                            </a>
                        </div>

                        <div className="grid grid-cols-4 gap-3">
                            <div className="animate-rise text-center py-3 bg-white/5 rounded-lg" style={{ "--i": 0 } as CSSProperties}>
                                <div className="text-xl font-bold text-white">
                                    {preview.summary.total}
                                </div>
                                <div className="text-xs text-[var(--text-muted)]">
                                    Total
                                </div>
                            </div>
                            <div className="animate-rise text-center py-3 bg-success/10 rounded-lg" style={{ "--i": 1 } as CSSProperties}>
                                <div className="text-xl font-bold text-success">
                                    {preview.summary.inLibrary}
                                </div>
                                <div className="text-xs text-[var(--text-muted)]">
                                    In Library
                                </div>
                            </div>
                            <div className="animate-rise text-center py-3 bg-success/10 rounded-lg" style={{ "--i": 2 } as CSSProperties}>
                                <div className="text-xl font-bold text-spotify">
                                    {canAcquire ? songsToDownload : preview.summary.downloadable}
                                </div>
                                <div className="text-xs text-[var(--text-muted)]">
                                    {canAcquire ? "To Download" : "Not in Library"}
                                </div>
                            </div>
                            <div className="animate-rise text-center py-3 bg-success/10 rounded-lg" style={{ "--i": 3 } as CSSProperties}>
                                <div className="text-xl font-bold text-success">
                                    ✓
                                </div>
                                <div className="text-xs text-[var(--text-muted)]">
                                    All Matched
                                </div>
                            </div>
                        </div>

                        {preview.summary.inLibrary > 0 && (
                            <Disclosure
                                open={expandedSection === "matched"}
                                onToggle={() => setExpandedSection(expandedSection === "matched" ? null : "matched")}
                                icon={<Check className="w-4 h-4 text-success" />}
                                label={`${plural(preview.summary.inLibrary, "song")} in your library`}
                                regionClassName="max-h-48 overflow-y-auto"
                            >
                                {preview.matchedTracks
                                    .filter((m) => m.localTrack)
                                    .map((match, i) => (
                                        <NumberedRow
                                            key={match.spotifyTrack.spotifyId}
                                            n={i + 1}
                                            title={match.localTrack?.title || match.spotifyTrack.title}
                                            subtitle={match.localTrack?.artistName || match.spotifyTrack.artist}
                                            trailing={formatTime(Math.round(match.spotifyTrack.durationMs / 1000))}
                                        />
                                    ))}
                            </Disclosure>
                        )}

                        {!canAcquire && preview.summary.downloadable > 0 && (
                            <p className="text-sm text-[var(--text-muted)]">
                                Songs not in your library are left out: {ACQUIRE_LOCKED}.
                            </p>
                        )}

                        {canAcquire && preview.albumsToDownload.length > 0 && (
                            <Disclosure
                                open={expandedSection === "download"}
                                onToggle={() => setExpandedSection(expandedSection === "download" ? null : "download")}
                                icon={<Download className="w-4 h-4 text-spotify" />}
                                label={`${plural(preview.albumsToDownload.length, "album")} to download`}
                            >
                                <div className="flex items-center justify-between px-4 py-2 bg-black/20">
                                    <button
                                        onClick={toggleAllAlbums}
                                        disabled={downloadableAlbumKeys(preview.albumsToDownload).length === 0}
                                        className="text-xs text-spotify hover:underline disabled:opacity-50 disabled:no-underline"
                                    >
                                        {selectedAlbums.size > 0 &&
                                        selectedAlbums.size ===
                                        downloadableAlbumKeys(preview.albumsToDownload).length
                                            ? "Deselect All"
                                            : "Select All"}
                                    </button>
                                    <span className="text-xs text-[var(--text-muted)]">
                                        {selectedAlbums.size} selected
                                    </span>
                                </div>
                                <div className="max-h-48 overflow-y-auto">
                                    {preview.albumsToDownload.map(
                                        (album, index) => {
                                            const albumKey =
                                                String(index);
                                            const unavailable = !canDownload(album);
                                            return (
                                                <label
                                                    key={albumKey}
                                                    className={`flex items-center gap-3 px-4 py-2.5 border-b border-white/5 last:border-0 ${unavailable ? "opacity-50 cursor-not-allowed" : "hover:bg-white/5 cursor-pointer"}`}
                                                >
                                                    <input
                                                        type="checkbox"
                                                        disabled={unavailable}
                                                        checked={selectedAlbums.has(
                                                            albumKey
                                                        )}
                                                        onChange={() =>
                                                            toggleAlbum(
                                                                albumKey
                                                            )
                                                        }
                                                        className="w-4 h-4 rounded border-white/20 bg-transparent text-spotify focus:ring-spotify focus:ring-offset-0"
                                                    />
                                                    {album.coverUrl && (
                                                        <div className="art w-10 h-10 rounded-md">
                                                            <CachedImage
                                                                src={album.coverUrl}
                                                                alt={album.albumName}
                                                                fill
                                                                sizes="40px"
                                                                className="object-cover"
                                                            />
                                                        </div>
                                                    )}
                                                    <div className="flex-1 min-w-0">
                                                        <div className="text-sm text-white truncate">
                                                            {
                                                                album.albumName
                                                            }
                                                        </div>
                                                        <div className="text-xs text-[var(--text-muted)] truncate">
                                                            {
                                                                album.artistName
                                                            }{" "}
                                                            ·{" "}
                                                            {plural(album.trackCount, "song")}
                                                            {unavailable && " · no musicbrainz id, needs soulseek"}
                                                        </div>
                                                    </div>
                                                </label>
                                            );
                                        }
                                    )}
                                </div>
                            </Disclosure>
                        )}

                        <div>
                            <label htmlFor="playlist-name" className="block text-sm font-medium text-[var(--text-primary)] mb-2">
                                Playlist Name
                            </label>
                            <input
                                id="playlist-name"
                                type="text"
                                value={playlistName}
                                onChange={(e) =>
                                    setPlaylistName(e.target.value)
                                }
                                placeholder="enter playlist name"
                                className="w-full bg-white/5 border border-white/10 rounded-lg px-4 py-3 text-white placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-spotify/50 focus:border-spotify transition-colors"
                            />
                        </div>

                        <div className="flex items-center gap-3 pt-2">
                            <Button
                                variant="ghost"
                                onClick={() => {
                                    setStep("input");
                                    setPreview(null);
                                    setStartRefusal(null);
                                }}
                            >
                                Back
                            </Button>
                            <Button
                                variant="primary"
                                onClick={handleStartImport}
                                disabled={!permissionKnown || (preview.summary.inLibrary === 0 && albumCount === 0)}
                                isLoading={isLoading}
                                className="flex-1 bg-success hover:bg-success hover:brightness-110"
                            >
                                {isLoading ? (
                                    "Starting..."
                                ) : preview.summary.inLibrary > 0 && albumCount > 0 ? (
                                    `Import ${plural(preview.summary.inLibrary, "song")} + Download ${plural(albumCount, "album")}`
                                ) : preview.summary.inLibrary > 0 ? (
                                    `Import ${plural(preview.summary.inLibrary, "song")}`
                                ) : albumCount > 0 ? (
                                    `Download ${plural(albumCount, "album")}`
                                ) : canAcquire ? (
                                    "Select albums to download"
                                ) : (
                                    "None of these songs are in your library"
                                )}
                            </Button>
                        </div>
                        {startRefusal && (
                            <p role="alert" className="text-xs text-danger-light">{startRefusal}</p>
                        )}
                    </div>
                )}

                {step === "importing" && importJob && (
                    <div className="animate-rise text-center py-12">
                        <GradientSpinner size="lg" className="mx-auto mb-4" />
                        <h2 className="text-lg font-bold text-white mb-1">
                            {importJob.status === "fetching"
                                ? "Fetching Playlist"
                                : importJob.status === "downloading"
                                ? "Queueing Album Downloads"
                                : importJob.status === "scanning"
                                ? "Scanning Library"
                                : importJob.status === "creating_playlist" ||
                                  importJob.status === "matching_tracks"
                                ? "Creating Playlist"
                                : "Starting Import"}
                        </h2>
                        <p className="text-sm text-[var(--text-secondary)] mb-6">
                            {importJob.status === "fetching" && (
                                <>Fetching tracks and matching to your library...</>
                            )}
                            {importJob.status === "downloading" && (
                                <>
                                    Queued {importJob.albumsCompleted} of{" "}
                                    {plural(importJob.albumsTotal, "album")}
                                </>
                            )}
                            {importJob.status === "pending" && (
                                <>
                                    {importJob.albumsTotal > 0
                                        ? `Waiting for ${plural(importJob.albumsTotal - importJob.albumsCompleted, "download")} to complete`
                                        : "Preparing import..."}
                                </>
                            )}
                            {importJob.status === "scanning" && (
                                <>Importing downloaded files into library</>
                            )}
                            {(importJob.status === "creating_playlist" ||
                                importJob.status === "matching_tracks") && (
                                <>Adding {plural(importJob.tracksMatched, "song")}</>
                            )}
                        </p>
                        <div className="w-full max-w-xs mx-auto bg-white/10 rounded-full h-1.5">
                            <div
                                className="bg-success h-1.5 rounded-full transition-all duration-200"
                                style={{ width: `${importJob.progress}%` }}
                            />
                        </div>
                        <p className="text-xs text-[var(--text-muted)] mt-3">
                            {importJob.progress}% complete • downloads continue
                            in the background
                        </p>
                        <Button
                            variant="secondary"
                            onClick={handleCancelImport}
                            isLoading={isCancelling}
                            className="mt-6"
                        >
                            {isCancelling ? "Cancelling..." : "Cancel Import"}
                        </Button>
                        <p className="text-xs text-[var(--text-muted)] mt-2">
                            Playlist will be created with tracks downloaded so
                            far
                        </p>
                    </div>
                )}

                {step === "complete" && importJob && (
                    <div className="animate-rise text-center py-12">
                        <div
                            className={
                                "w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-4 " +
                                (importJob.status === "failed"
                                    ? "bg-danger"
                                    : importJob.status === "cancelled"
                                    ? "bg-warning"
                                    : "bg-success")
                            }
                        >
                            {importJob.status === "failed" || importJob.status === "cancelled" ? (
                                <X className="w-7 h-7 text-white" />
                            ) : (
                                <Check className="w-7 h-7 text-black" />
                            )}
                        </div>

                        <h2 className="text-lg font-bold text-white mb-1">
                            {importJob.status === "failed"
                                ? "Import Failed"
                                : importJob.status === "cancelled"
                                ? "Import Cancelled"
                                : "Import Complete"}
                        </h2>

                        {importJob.status === "failed" ? (
                            <p className="text-sm text-[var(--text-secondary)]">
                                {importJob.error ||
                                    "Something went wrong while importing."}
                            </p>
                        ) : importJob.status === "cancelled" ? (
                            <p className="text-sm text-[var(--text-secondary)]">
                                {importJob.createdPlaylistId
                                    ? `Import cancelled. A playlist was created with ${plural(importJob.tracksMatched, "matched track")}.`
                                    : "Import cancelled. No tracks had been matched yet."}
                            </p>
                        ) : (
                            <>
                                <p className="text-sm text-[var(--text-secondary)]">
                                    {importJob.tracksMatched > 0
                                        ? `Added ${plural(importJob.tracksMatched, "song")} to your playlist`
                                        : "Playlist created (songs still downloading)"}
                                </p>
                                {importJob.tracksDownloadable > 0 &&
                                    importJob.tracksMatched < importJob.tracksTotal && (
                                        <p className="text-sm text-warning mt-2">
                                            {plural(importJob.tracksDownloadable, "song")} still downloading
                                        </p>
                                    )}
                            </>
                        )}
                        <div className="flex items-center justify-center gap-3 mt-6">
                            <Button
                                variant="ghost"
                                onClick={() => {
                                    setStep("input");
                                    setUrl("");
                                    setPreview(null);
                                    setImportJob(null);
                                    setRefreshStatusMessage(null);
                                }}
                            >
                                Import Another
                            </Button>
                            {importJob.tracksDownloadable > 0 &&
                                importJob.tracksMatched <
                                    importJob.tracksTotal && (
                                    <Button
                                        variant="secondary"
                                        onClick={async () => {
                                            try {
                                                setIsLoading(true);
                                                setRefreshStatusMessage(null);
                                                const result = await api.post<{
                                                    added: number;
                                                    total: number;
                                                }>(
                                                    pathFor("/spotify/import", importJob.id, "refresh"),
                                                    {}
                                                );
                                                if (result.added > 0) {
                                                    setRefreshStatusMessage(
                                                        `Added ${plural(result.added, "new song")}.`
                                                    );
                                                    setImportJob((prev) =>
                                                        prev
                                                            ? {
                                                                  ...prev,
                                                                  tracksMatched:
                                                                      result.total,
                                                              }
                                                            : prev
                                                    );
                                                } else {
                                                    setRefreshStatusMessage(
                                                        "Albums still downloading. Try again later."
                                                    );
                                                }
                                            } catch {
                                                setRefreshStatusMessage(
                                                    "Failed to refresh."
                                                );
                                            } finally {
                                                setIsLoading(false);
                                            }
                                        }}
                                        disabled={isLoading}
                                    >
                                        {isLoading
                                            ? "Refreshing..."
                                            : "Refresh"}
                                    </Button>
                                )}
                            {refreshStatusMessage && (
                                <p className="text-xs text-[var(--text-muted)] mt-3">
                                    {refreshStatusMessage}
                                </p>
                            )}
                            {importJob.createdPlaylistId && (
                                <Button
                                    variant="primary"
                                    onClick={() =>
                                        router.push(
                                            pathFor("/playlist", String(importJob.createdPlaylistId))
                                        )
                                    }
                                    className="bg-success hover:bg-success hover:brightness-110"
                                >
                                    View Playlist
                                </Button>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

export default function ImportPlaylistPage() {
    return (
        <Suspense
            fallback={
                <LoadingScreen />
            }
        >
            <ImportPlaylistPageContent />
        </Suspense>
    );
}
