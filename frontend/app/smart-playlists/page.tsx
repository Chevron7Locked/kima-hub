"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ListFilter, Play, Plus } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import { PageHeader } from "@/components/layout/PageHeader";
import { buttonClass } from "@/components/ui/Button";
import { MediaCard } from "@/components/cards/MediaCard";
import { notify } from "@/lib/notify";
import { plural } from "@/lib/format";
import { pathFor } from "@/lib/paths";
import { playablePlaylist, type PlaylistTrack } from "@/lib/playlist-track";
import { queueSource } from "@/lib/queue-source";
import { useAudioControls } from "@/lib/audio-context";
import { asEntries } from "@/features/smart-playlists/components/SmartTrackList";
import { useSmartPlaylistsQuery } from "@/features/smart-playlists/hooks";
import { emptyGroup, parseRules, ruleCount } from "@/features/smart-playlists/rules";
import { fetchSmartPlaylistResult } from "@/features/smart-playlists/playback";
import type { SmartPlaylist } from "@/features/smart-playlists/types";

function SmartPlaylistCard({
    playlist,
    index,
    onPlay,
    busy,
}: {
    playlist: SmartPlaylist;
    index: number;
    onPlay: (playlist: SmartPlaylist) => void;
    busy: boolean;
}) {
    const rules = parseRules(playlist.rules);
    const count = ruleCount(rules?.root ?? emptyGroup());
    return (
        <MediaCard
            href={pathFor("/smart-playlists", playlist.id)}
            title={playlist.name}
            subtitle={playlist.description || plural(count, "rule")}
            imageUrl={null}
            fallbackIcon={ListFilter}
            type="track"
            index={index}
            badge={<Badge variant="ai">smart</Badge>}
            action={{ icon: Play, label: "play", onClick: () => onPlay(playlist), busy }}
        />
    );
}

/** The user's smart playlists: rule-driven lists, one card each, with the way in to the first one. */
export default function SmartPlaylistsPage() {
    const router = useRouter();
    const { playTracks } = useAudioControls();
    const [playingId, setPlayingId] = useState<string | null>(null);

    const { data: playlists = [], isLoading, isError, refetch } = useSmartPlaylistsQuery();

    const handlePlay = async (playlist: SmartPlaylist) => {
        setPlayingId(playlist.id);
        try {
            const result: PlaylistTrack[] = await fetchSmartPlaylistResult(playlist.id);
            const queue = playablePlaylist(asEntries(result));
            if (queue) playTracks(queue.tracks, 0, { source: queueSource.smart(playlist.id) });
            else notify.info("nothing matches these rules yet");
        } catch (error) {
            console.error("Failed to play smart playlist:", error);
            notify.error("couldn't play the smart playlist");
        } finally {
            setPlayingId(null);
        }
    };

    return (
        <div className="min-h-screen bg-gradient-to-b from-[#0a0a0a] to-black section-stack">
            <PageHeader
                title="smart playlists"
                description={plural(playlists.length, "smart playlist")}
                actions={
                    <Link href="/smart-playlists/new" className={buttonClass("primary", "sm")}>
                        <Plus className="h-3.5 w-3.5" />
                        new smart playlist
                    </Link>
                }
            />

            <div className="relative page-shell page-end animate-rise">
                {isLoading ? (
                    <LoadingScreen />
                ) : isError ? (
                    <div className="rounded-lg border border-danger/20 bg-danger/10 px-4 py-3">
                        <p className="text-xs text-danger-light">couldn&apos;t load smart playlists</p>
                        <button
                            type="button"
                            onClick={() => refetch()}
                            className="mt-1 rounded text-xs text-[var(--text-secondary)] transition-colors hover:text-white"
                        >
                            try again
                        </button>
                    </div>
                ) : playlists.length === 0 ? (
                    <EmptyState
                        icon={<ListFilter className="h-12 w-12" />}
                        title="no smart playlists yet"
                        description="a smart playlist gathers songs by rules and keeps up as your library changes"
                        action={{
                            label: "make your first smart playlist",
                            onClick: () => router.push("/smart-playlists/new"),
                        }}
                    />
                ) : (
                    <div className="grid-media">
                        {playlists.map((playlist, index) => (
                            <SmartPlaylistCard
                                key={playlist.id}
                                playlist={playlist}
                                index={index}
                                onPlay={handlePlay}
                                busy={playingId === playlist.id}
                            />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
