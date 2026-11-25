import { usePlayRow } from "@/hooks/usePlayRow";
import { useQueueFrom } from "@/lib/queue-source";

/**
 * The big play button of an album, artist or Discover page. It is current only while the loaded queue came from
 * `source`: then it pauses or resumes where it is, otherwise it runs `start`. `label` is `startLabel` until then,
 * and "pause" or "resume" (followed by `name`, when given) after.
 */
export function useSourcePlay(source: string, start: () => void, startLabel: string, name?: string) {
    const { isPlaying, playRow, playLabel } = usePlayRow();
    const isCurrent = useQueueFrom(source);
    return {
        showPause: isCurrent && isPlaying,
        label: playLabel(isCurrent, startLabel, name),
        onPress: () => playRow(isCurrent, start),
    };
}
