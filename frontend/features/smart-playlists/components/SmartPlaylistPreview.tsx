"use client";

import { useState } from "react";
import { AlertCircle, RefreshCw } from "lucide-react";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { notify } from "@/lib/notify";
import { playablePlaylist } from "@/lib/playlist-track";
import { useAudioControls } from "@/lib/audio-context";
import { usePlayRow } from "@/hooks/usePlayRow";
import { useSmartPlaylistPreview, type SmartPlaylistDraft } from "../hooks";
import { fetchSmartPlaylistDraftResult } from "../playback";
import { asEntries, PreviewCount, SmartTrackList, SmartTrackSkeleton } from "./SmartTrackList";

interface SmartPlaylistPreviewProps {
    /** The rules the form holds; null while a rule is incomplete, when nothing is asked. */
    draft: SmartPlaylistDraft | null;
    /** The queue source of the rows' play buttons: the saved playlist's, or the editor's own. */
    source: string;
}

/**
 * The live result of the rules being edited: re-asked a moment after they stop changing, with its own loading and
 * error states so a failed preview never reads as "no matches".
 */
export function SmartPlaylistPreview({ draft, source }: SmartPlaylistPreviewProps) {
    const preview = useSmartPlaylistPreview(draft);
    const tracks = preview.data?.tracks ?? [];
    const total = preview.data?.total ?? 0;
    const { playTracks } = useAudioControls();
    const { playRow } = usePlayRow();
    const [gathering, setGathering] = useState(false);

    // A pressed row plays from the whole draft result, not just the window the preview draws. The rows on screen
    // and this gather run the same draft — the one the rows were fetched with, never one still being typed — two
    // evaluations of which the pressed song is looked up by identity: where it left the result, no other song is
    // started in its place.
    const handlePlayRow = (index: number, isCurrent: boolean) => {
        const base = preview.settledDraft;
        if (gathering || !base) return;
        playRow(isCurrent, () => {
            setGathering(true);
            void (async () => {
                try {
                    const result = await fetchSmartPlaylistDraftResult(base);
                    const start = result.findIndex((track) => track.id === tracks[index]?.id);
                    if (start < 0) {
                        notify.info("that song isn't in the result anymore");
                        return;
                    }
                    const queue = playablePlaylist(asEntries(result), start);
                    if (queue) playTracks(queue.tracks, queue.start, { source });
                } catch (error) {
                    console.error("Failed to load the draft's songs:", error);
                    notify.error("couldn't load the smart playlist's songs");
                } finally {
                    setGathering(false);
                }
            })();
        });
    };

    return (
        <section aria-label="preview" className="space-y-3">
            <div className="flex min-h-8 flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold tracking-tight text-white">preview</h2>
                {draft && (preview.isDebouncing || preview.isFetching) && (
                    <span className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                        <GradientSpinner size="sm" />
                        checking
                    </span>
                )}
                {draft && !preview.isDebouncing && !preview.isFetching && preview.data && (
                    <span className="text-xs tabular-nums text-[var(--text-secondary)]">
                        {plural(total, "song")} match
                    </span>
                )}
            </div>

            {!draft ? (
                <p className="text-xs text-[var(--text-muted)]">
                    finish every rule to see what matches
                </p>
            ) : preview.isError ? (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-danger/20 bg-danger/10 px-4 py-3">
                    <AlertCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-danger-light" />
                    <p className="text-xs text-danger-light">couldn&apos;t check these rules</p>
                    <button
                        type="button"
                        onClick={() => preview.refetch()}
                        className="flex items-center gap-1 rounded text-xs text-[var(--text-secondary)] transition-colors hover:text-white"
                    >
                        <RefreshCw className="h-3 w-3" />
                        try again
                    </button>
                </div>
            ) : !preview.data ? (
                <SmartTrackSkeleton rows={4} />
            ) : total === 0 ? (
                <p className="rounded-lg border border-white/10 bg-white/[0.02] px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                    no songs match these rules yet
                </p>
            ) : (
                <div
                    className={cn(
                        "overflow-hidden rounded-lg border border-white/10 bg-white/[0.02] py-1",
                        preview.isFetching && "opacity-70",
                    )}
                >
                    <SmartTrackList tracks={tracks} source={source} onPlayRow={handlePlayRow} />
                    <div className="px-4 pb-2 pt-1">
                        <PreviewCount shown={tracks.length} total={total} />
                    </div>
                </div>
            )}
        </section>
    );
}
