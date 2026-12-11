"use client";

import { useRouter } from "next/navigation";
import { PageHeader } from "@/components/layout/PageHeader";
import { pathFor } from "@/lib/paths";
import { SmartPlaylistForm } from "@/features/smart-playlists/components/SmartPlaylistForm";

/** Making a smart playlist: the rules are edited here, with their live result beside them. */
export default function NewSmartPlaylistPage() {
    const router = useRouter();
    return (
        <div className="min-h-screen bg-gradient-to-b from-[#0a0a0a] to-black section-stack">
            <PageHeader
                title="new smart playlist"
                description="rules pick the songs, and the list keeps up as your library changes"
            />
            <div className="relative page-shell page-end">
                <SmartPlaylistForm
                    onSaved={(playlist) => router.push(pathFor("/smart-playlists", playlist.id))}
                    onCancel={() => router.push("/smart-playlists")}
                />
            </div>
        </div>
    );
}
