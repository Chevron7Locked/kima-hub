import type { Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { songLinkService, SongLinkResult } from "./songlink";
import { recogniseMusicLink } from "./musicLink";
import { musicBrainzService } from "./musicbrainz";
import { topVoted } from "../utils/votes";
import { pickRecording } from "./recordingMatch";
import { failureCause } from "../utils/outcome";

interface ResolvedTrack {
    sourceUrl: string;
    platform: string | null;
    spotifyId: string | null;
    isrc: string | null;
    title: string;
    artist: string;
    album: string | null;
    genres: string[];
    tags: string[];
    coverUrl: string | null;
    songLinkData: SongLinkResult | null;
}

class TrackIdentityService {
    async resolveUrl(url: string): Promise<ResolvedTrack | null> {
        const platform = recogniseMusicLink(url)?.platform ?? null;

        const songLinkData = await songLinkService.resolve(url);
        if (!songLinkData) return null;

        const spotifyId = songLinkData.spotifyId;
        let title = songLinkData.title;
        let artist = songLinkData.artist;
        let album: string | null = null;
        let isrc: string | null = null;
        let coverUrl = songLinkData.thumbnailUrl;

        if (!title || !artist) return null;

        // If we have a Spotify ID, fetch full metadata including ISRC
        if (spotifyId) {
            try {
                const { spotifyService } = await import("./spotify");
                const trackData = await spotifyService.getTrackBySpotifyId(spotifyId);
                if (trackData) {
                    isrc = trackData.isrc;
                    album = trackData.album || null;
                    title = trackData.title || title;
                    artist = trackData.artist || artist;
                    coverUrl = trackData.coverUrl || coverUrl;
                }
            } catch (err) {
                logger.debug(`Could not fetch Spotify metadata for ${spotifyId}: ${err}`);
            }
        }

        // Resolve genres via MusicBrainz if ISRC available
        let genres: string[] = [];
        let tags: string[] = [];

        if (isrc) {
            const mbRecording = await musicBrainzService.lookupRecordingsByIsrc(isrc);
            const recording =
                mbRecording.kind === "answered"
                    ? pickRecording(mbRecording.value, { title, artists: [artist], durationSec: null })
                    : null;
            if (recording) {
                const genreData = await musicBrainzService.getRecordingGenres(recording.id);
                if (genreData.kind === "answered") {
                    genres = topVoted(genreData.value.genres, 5);
                    tags = topVoted(genreData.value.tags, 10);
                } else if (genreData.kind !== "absent") {
                    logger.debug(
                        `MusicBrainz genre lookup ${genreData.kind} for ISRC ${isrc}: ${failureCause(genreData)}`
                    );
                }
            } else if (mbRecording.kind !== "absent" && mbRecording.kind !== "answered") {
                logger.debug(
                    `ISRC lookup ${mbRecording.kind} for ${isrc}: ${failureCause(mbRecording)}`
                );
            }
        }

        return {
            sourceUrl: url,
            platform,
            spotifyId,
            isrc,
            title,
            artist,
            album,
            genres,
            tags,
            coverUrl,
            songLinkData,
        };
    }

    // The track's genres are its identified recording's: this set replaces whatever an earlier answer left, and each
    // keeps its place in `genreNames` (most voted first) as its rank. Songs of one album finish together with the same
    // new genres: inserts skip duplicates, wait for a genre another song is creating, and go in name order so two songs
    // never wait on each other. A caller's transaction (`within`) holds the writes when given.
    async populateTrackGenres(trackId: string, genreNames: string[], within?: Prisma.TransactionClient): Promise<void> {
        const ordered = [...new Set(genreNames)];
        const names = [...ordered].sort();
        const write = async (tx: Prisma.TransactionClient): Promise<void> => {
            if (names.length > 0) {
                await tx.genre.createMany({ data: names.map((name) => ({ name })), skipDuplicates: true });
            }
            const genres = names.length > 0
                ? await tx.genre.findMany({ where: { name: { in: names } }, select: { id: true, name: true } })
                : [];
            const ids = genres.map((g) => g.id);
            if (ids.length > 0) {
                await tx.trackGenre.createMany({
                    data: ids.map((genreId) => ({ trackId, genreId })),
                    skipDuplicates: true,
                });
                // A song's own rows: no other song writes them, so these updates wait on nothing.
                for (const { id, name } of genres) {
                    await tx.trackGenre.update({
                        where: { trackId_genreId: { trackId, genreId: id } },
                        data: { rank: ordered.indexOf(name) },
                    });
                }
            }
            await tx.trackGenre.deleteMany({ where: { trackId, genreId: { notIn: ids } } });
        };
        if (within) await write(within);
        else await prisma.$transaction(write);
    }
}

export const trackIdentityService = new TrackIdentityService();
