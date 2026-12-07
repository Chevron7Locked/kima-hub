/**
 * The names of a preview's play button, from one place so every list says the same. A press on a preview that is
 * loading or playing ends it, so the pause name covers both.
 */
export function previewLabels(title: string): { play: string; pause: string } {
    return { play: `play preview of ${title}`, pause: `pause preview of ${title}` };
}
