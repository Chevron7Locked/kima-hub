"use client";

import { useParams, useRouter } from "next/navigation";
import { ListFilter } from "lucide-react";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import { PageHeader } from "@/components/layout/PageHeader";
import { PageMessage } from "@/components/ui/PageMessage";
import { pathFor } from "@/lib/paths";
import { SmartPlaylistForm } from "@/features/smart-playlists/components/SmartPlaylistForm";
import { useSmartPlaylistQuery } from "@/features/smart-playlists/hooks";

/** Editing a smart playlist's rules, sort and limit; leaving with unsaved edits asks first. */
export default function EditSmartPlaylistPage() {
    const params = useParams();
    const router = useRouter();
    const id = params.id as string;
    const { data: playlist, isLoading } = useSmartPlaylistQuery(id);

    if (isLoading) {
        return <LoadingScreen />;
    }

    if (!playlist) {
        return (
            <PageMessage
                icon={<ListFilter className="h-10 w-10" />}
                title="smart playlist not found"
                description="Deleted or not yours."
                action={{ label: "smart playlists", href: "/smart-playlists" }}
            />
        );
    }

    return (
        <div className="min-h-screen bg-gradient-to-b from-[#0a0a0a] to-black section-stack">
            <PageHeader
                title={`edit ${playlist.name}`}
                description="rules pick the songs, and the list keeps up as your library changes"
            />
            <div className="relative page-shell page-end">
                <SmartPlaylistForm
                    initial={playlist}
                    onSaved={() => router.push(pathFor("/smart-playlists", id))}
                    onCancel={() => router.push(pathFor("/smart-playlists", id))}
                />
            </div>
        </div>
    );
}
