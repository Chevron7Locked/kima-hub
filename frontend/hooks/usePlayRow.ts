import { useCallback, useLayoutEffect, useRef } from "react";
import { useAudioPlayback, useAudioControls } from "@/lib/audio-context";

/**
 * What pressing play on a song row does: on the current row it pauses or resumes; on any other row `start` runs. A
 * double click or tap resumes a paused current row and never pauses, as click, click, double click would.
 */
export function usePlayRow() {
    const { isPlaying } = useAudioPlayback();
    const { pause, resumeWithGesture } = useAudioControls();
    // A ref, not the render: rows of a memoised list may hold a stale copy of the callback.
    const playingRef = useRef(isPlaying);
    useLayoutEffect(() => {
        playingRef.current = isPlaying;
    }, [isPlaying]);

    const playRow = useCallback(
        (isCurrent: boolean, start: () => void, gesture: "press" | "double" = "press") => {
            if (!isCurrent) {
                start();
            } else if (playingRef.current) {
                if (gesture === "press") pause();
            } else {
                void resumeWithGesture();
            }
        },
        [pause, resumeWithGesture],
    );

    // Named by what `playRow` does when pressed; `name` names what pauses or resumes. A queue restored after a reload
    // counts as current, so it says resume.
    const playLabel = useCallback(
        (isCurrent: boolean, startLabel: string, name?: string) => {
            if (!isCurrent) return startLabel;
            const verb = isPlaying ? "pause" : "resume";
            return name ? `${verb} ${name}` : verb;
        },
        [isPlaying],
    );

    return { isPlaying, playRow, playLabel };
}
