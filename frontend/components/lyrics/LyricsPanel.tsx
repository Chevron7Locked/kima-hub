"use client";

import { ActivitySubpanel } from "@/components/activity/ActivitySubpanel";
import { LyricsView } from "./LyricsView";

export function LyricsPanel({ onBack }: { onBack: () => void }) {
    return (
        <ActivitySubpanel title="Lyrics" onBack={onBack}>
            <LyricsView variant="panel" />
        </ActivitySubpanel>
    );
}
