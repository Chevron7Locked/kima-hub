/**
 * How far into a podcast episode a listener is, as a percent capped at 100: the length stored with their progress
 * when it is above 0, else the episode's own length, else 0.
 */
export function episodePercent(currentTime: number, storedLength: number, episodeLength: number): number {
    const length = storedLength > 0 ? storedLength : episodeLength;
    return length > 0 ? Math.min(100, (currentTime / length) * 100) : 0;
}
