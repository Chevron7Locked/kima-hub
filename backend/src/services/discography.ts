/**
 * Which MusicBrainz release groups an artist page lists as a discography. Both artist pages (library and Discover)
 * use it, so they never disagree: a release group carrying any secondary type below is not an album to offer.
 */

const EXCLUDED_SECONDARY_TYPES: ReadonlySet<string> = new Set([
    "Live",
    "Compilation",
    "Soundtrack",
    "Remix",
    "DJ-mix",
    "Mixtape/Street",
    "Demo",
    "Interview",
    "Audio drama",
    "Audiobook",
    "Spokenword",
]);

interface ReleaseGroupLike {
    "secondary-types"?: string[] | null;
}

function isDiscographyReleaseGroup(rg: ReleaseGroupLike): boolean {
    return !(rg["secondary-types"] ?? []).some((type) => EXCLUDED_SECONDARY_TYPES.has(type));
}

export function discographyReleaseGroups<T extends ReleaseGroupLike>(releaseGroups: T[]): T[] {
    return releaseGroups.filter(isDiscographyReleaseGroup);
}
