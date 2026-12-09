/** Seed artists for discovery (recent plays, else the library) and album ownership checks. */

import { prisma } from '../../utils/db';
import { logger } from '../../utils/logger';
import { lidarrService } from '../lidarr';
import { subWeeks } from 'date-fns';
import { normalizeForMatching, stringSimilarity } from '../../utils/normalization';
import { LIBRARY_LOCATION } from '../libraryFilters';
import { hasRealArtistId, sameArtist } from './discoverEvidence';
import { normalizeArtistName } from '../artistIdentity';
import { foldTitle, foldedTitlesAgree, type FoldedTitle } from '../albumIdentity';
import { librarySong, listenCounts } from '../stats/listens';
import { ownedIndexVersion } from './ownedIndexVersion';
import { ACTIVE_STATUSES } from '../downloads/jobStatuses';

export interface SeedArtist {
    name: string;
    /** absent or null when MusicBrainz has not resolved this artist yet. */
    mbid?: string | null;
}

/** An owned album's artist and title, each folded once for both name rules (see `isOwnedUnderName`). */
interface OwnedName {
    artistName: string;
    artistMbid: string | null;
    /** The strict rule's artist fold, and the fuzzy rule's (no leading article, no edition notes). */
    artistFolded: string;
    artistLoose: string;
    title: FoldedTitle;
    titleLoose: string;
}

/**
 * Owned-album snapshot, rebuilt once per TTL instead of queried per candidate. Only a library album counts as owned:
 * `owned` lists LIBRARY rows plus ownership records, leaving out a Discover-only release group.
 */
interface OwnedAlbumIndex {
    owned: OwnedName[];
}

export class DiscoverySeeding {
    private readonly DEFAULT_SEED_COUNT = 10;
    private readonly MIN_LISTENS_THRESHOLD = 5;
    private readonly RECENT_LISTENS_LIMIT = 50;
    private readonly OWNED_INDEX_TTL_MS = 5 * 60 * 1000; // one discovery run's worth of candidate checks
    /** The snapshot, with when and under which `ownedIndexVersion` it was read. */
    private ownedIndexCache: (OwnedAlbumIndex & { builtAt: number; version: number }) | null = null;
    private ownedIndexLoad: { version: number; promise: Promise<OwnedAlbumIndex> } | null = null;

    /**
     * Seed artists from the user's last four weeks of listens, a listen in the last two weeks counting double; the
     * library's most engaged artists when there are too few listens.
     */
    async getSeedArtists(userId: string, seedCount?: number): Promise<SeedArtist[]> {
        const limit = seedCount ?? this.DEFAULT_SEED_COUNT;
        const twoWeeksAgo = subWeeks(new Date(), 2);
        const fourWeeksAgo = subWeeks(new Date(), 4);

        const recentListens = await listenCounts(userId, {
            since: fourWeeksAgo,
            // A seed is about taste: a song whose file has gone still says what this person likes, so every library
            // song counts.
            song: librarySong,
            sources: ['LIBRARY'],
        });

        const weightedListens = recentListens
            .map(listen => {
                const weight = listen.lastListenedAt >= twoWeeksAgo ? 2 : 1;
                return {
                    trackId: listen.trackId,
                    weightedCount: listen.listens * weight,
                    rawCount: listen.listens,
                };
            })
            .filter(p => p.rawCount >= this.MIN_LISTENS_THRESHOLD) // Filter <5 listens
            .sort((a, b) => b.weightedCount - a.weightedCount)
            .slice(0, this.RECENT_LISTENS_LIMIT);

        if (weightedListens.length < this.MIN_LISTENS_THRESHOLD) {
            return this.getFallbackSeedArtists(limit);
        }

        const tracks = await prisma.track.findMany({
            where: {
                id: { in: weightedListens.map((p) => p.trackId) },
                album: { location: LIBRARY_LOCATION },
            },
            include: { album: { include: { artist: true } } },
        });

        // Most played first: the rows come back in the database's order, so the plays' rank is walked, not the rows'.
        const trackById = new Map(tracks.map((track) => [track.id, track]));
        const artistMap = new Map<string, SeedArtist>();
        for (const { trackId } of weightedListens) {
            const track = trackById.get(trackId);
            if (!track) continue;
            const artist = track.album.artist;
            if (!artistMap.has(track.album.artistId) && hasRealArtistId(artist.mbid)) {
                artistMap.set(track.album.artistId, {
                    name: artist.name,
                    mbid: artist.mbid,
                });
            }
        }

        const artists = Array.from(artistMap.values()).slice(0, limit);
        logger.debug(`[DiscoverySeeding] Found ${artists.length} recency-weighted seed artists`);
        return artists;
    }

    /**
     * The artists with the most albums and tracks, for users with too little play history. Ties go by name, then id.
     */
    private async getFallbackSeedArtists(limit: number): Promise<SeedArtist[]> {
        logger.debug('[DiscoverySeeding] Insufficient play history, falling back to library');

        // Score: album count + track count / 10, over library albums; an artist with no real MBID cannot seed
        // (hasRealArtistId's rule: no MBID, or a temp- placeholder).
        const rows = await prisma.$queryRaw<Array<{ name: string; mbid: string }>>`
            SELECT ar.name, ar.mbid
            FROM "Artist" ar
            JOIN "Album" al ON al."artistId" = ar.id AND al.location = ${LIBRARY_LOCATION}::"AlbumLocation"
            LEFT JOIN "Track" t ON t."albumId" = al.id
            WHERE ar.mbid IS NOT NULL AND ar.mbid NOT LIKE 'temp-%'
            GROUP BY ar.id, ar.name, ar.mbid
            ORDER BY COUNT(DISTINCT al.id) + COUNT(t.id) / 10.0 DESC, ar.name ASC, ar.id ASC
            LIMIT ${limit}
        `;

        logger.debug(`[DiscoverySeeding] Selected ${rows.length} fallback artists by engagement score`);

        return rows.map((r) => ({ name: r.name, mbid: r.mbid }));
    }

    /** The owned-album snapshot, cached for OWNED_INDEX_TTL_MS or until `forgetOwnedIndex`. */
    async getOwnedAlbumIndex(): Promise<OwnedAlbumIndex> {
        const now = Date.now();
        // A snapshot read under an older version predates a write that called `forgetOwnedIndex`, and so does a load
        // still reading under one; neither is used for a read that starts now.
        const version = ownedIndexVersion();
        if (this.ownedIndexCache && this.ownedIndexCache.version === version && now - this.ownedIndexCache.builtAt < this.OWNED_INDEX_TTL_MS) {
            return this.ownedIndexCache;
        }
        // Single-flight: concurrent candidate checks on a cold/expired cache share
        // one DB load instead of each firing the full-table album/ownedAlbum scan.
        if (!this.ownedIndexLoad || this.ownedIndexLoad.version !== version) {
            const load = {
                version,
                promise: this.buildOwnedAlbumIndex()
                    .then((index) => {
                        // Kept unless a newer load already stored a snapshot.
                        if (!this.ownedIndexCache || this.ownedIndexCache.version <= version) {
                            this.ownedIndexCache = { ...index, builtAt: now, version };
                        }
                        return index;
                    })
                    .finally(() => {
                        if (this.ownedIndexLoad === load) this.ownedIndexLoad = null;
                    }),
            };
            this.ownedIndexLoad = load;
        }
        return this.ownedIndexLoad.promise;
    }

    private async buildOwnedAlbumIndex(): Promise<OwnedAlbumIndex> {
        const [albumRows, ownedAlbumRows] = await Promise.all([
            prisma.album.findMany({
                select: { rgMbid: true, title: true, location: true, artist: { select: { name: true, mbid: true } } },
            }),
            prisma.ownedAlbum.findMany({
                select: { rgMbid: true, artist: { select: { name: true, mbid: true } } },
            }),
        ]);

        // A release group that is only a Discover album is not owned, even where an ownership record names it.
        const libraryRows = albumRows.filter((a) => a.location === LIBRARY_LOCATION);
        const libraryRgs = new Set(libraryRows.map((a) => a.rgMbid));
        const discoverOnlyRgs = new Set(
            albumRows.filter((a) => a.location !== LIBRARY_LOCATION && !libraryRgs.has(a.rgMbid)).map((a) => a.rgMbid)
        );
        const ownedRows = ownedAlbumRows.filter((o) => !discoverOnlyRgs.has(o.rgMbid));

        // An OwnedAlbum names no title of its own. Its library album row has one; with that row gone, a suggestion's
        // record of the same release group still does.
        const albumTitles = new Map(libraryRows.map((a) => [a.rgMbid, a.title]));
        const untitled = ownedRows.map((o) => o.rgMbid).filter((rg) => !albumTitles.has(rg));
        const suggested = untitled.length > 0
            ? await prisma.discoveryAlbum.findMany({
                where: { rgMbid: { in: untitled } },
                select: { rgMbid: true, albumTitle: true },
            })
            : [];
        for (const record of suggested) {
            if (!albumTitles.has(record.rgMbid)) albumTitles.set(record.rgMbid, record.albumTitle);
        }

        const named = (artistName: string, artistMbid: string | null, title: string): OwnedName => ({
            artistName,
            artistMbid,
            artistFolded: normalizeArtistName(artistName),
            artistLoose: normalizeForMatching(artistName),
            title: foldTitle(title),
            titleLoose: normalizeForMatching(title),
        });
        // An owned album whose album row is gone is still owned, under the title a suggestion recorded.
        const owned = libraryRows.map((a) => named(a.artist.name, a.artist.mbid, a.title));
        for (const o of ownedRows) {
            const title = albumTitles.get(o.rgMbid);
            if (title) owned.push(named(o.artist.name, o.artist.mbid, title));
        }
        return { owned };
    }

    /**
     * Whether an album is owned: OwnedAlbum, Album, pending downloads, Lidarr, recent failures, then names
     * (`isOwnedUnderName`). A past Discover pick is not owned: how long it stays out is the listener's
     * `exclusionMonths`. Names never take an owned album of a namesake: another real MusicBrainz id than
     * `artistMbid` is another artist.
     */
    async isAlbumOwned(
        albumMbid: string,
        userId: string,
        artistName?: string,
        albumTitle?: string,
        artistMbid?: string | null
    ): Promise<boolean> {
        // Exact MBID checks. Only a library album is owned: a Discover album is not, and an ownership record counts
        // unless the album it names is in Discover (a record whose album row is gone still counts).
        const albumsOfRelease = await prisma.album.findMany({
            where: { rgMbid: albumMbid },
            select: { location: true },
        });
        if (albumsOfRelease.some((a) => a.location === LIBRARY_LOCATION)) return true;

        if (albumsOfRelease.length === 0) {
            const ownedAlbum = await prisma.ownedAlbum.findFirst({
                where: { rgMbid: albumMbid },
            });
            if (ownedAlbum) return true;
        }

        const pendingDownload = await prisma.downloadJob.findFirst({
            where: {
                targetMbid: albumMbid,
                status: { in: ACTIVE_STATUSES },
            },
        });
        if (pendingDownload) return true;

        const inLidarr = await lidarrService.isAlbumAvailable(albumMbid);
        if (inLidarr) return true;

        const unavailable = await this.isAlbumUnavailable(albumMbid, userId);
        if (unavailable) return true;

        return !!artistName && !!albumTitle && (await this.isOwnedUnderName(artistName, albumTitle, artistMbid));
    }

    /**
     * Whether an owned album has this artist and title under another id. Either rule counts: strict (artist folded
     * equal, titles agree) or fuzzy (artist sharing its first word and title both 75% alike; not asked of a one-letter
     * first word). The same artist is told by MusicBrainz id when both have a real one (`sameArtist`), so a namesake's
     * album never counts.
     */
    async isOwnedUnderName(artistName: string, albumTitle: string, artistMbid?: string | null): Promise<boolean> {
        if (!artistName || !albumTitle) return false;
        const asked = { artistName, artistMbid };
        const strictArtist = normalizeArtistName(artistName);
        const looseArtist = normalizeForMatching(artistName);
        const firstWord = looseArtist.split(' ')[0];
        // Allow 2+ character names (handles U2, AC/DC, M83, etc.)
        const fuzzy = !!firstWord && firstWord.length >= 2;
        const askedTitle = foldTitle(albumTitle);
        const looseTitle = normalizeForMatching(albumTitle);
        if (!strictArtist && !fuzzy) return false;

        const { owned } = await this.getOwnedAlbumIndex();
        const match = owned.find((o) =>
            (!!strictArtist &&
                sameArtist(o, asked, () => o.artistFolded === strictArtist) &&
                foldedTitlesAgree(o.title, askedTitle)) ||
            (fuzzy &&
                sameArtist(o, asked, () => o.artistLoose.startsWith(firstWord) && stringSimilarity(looseArtist, o.artistLoose) >= 75) &&
                stringSimilarity(looseTitle, o.titleLoose) >= 75)
        );
        if (match) {
            logger.debug(`[DiscoverySeeding] Owned under another id: ${artistName} - ${albumTitle} = ${match.artistName}`);
        }
        return !!match;
    }

    /** Whether the album failed to download for this user in the last 4 weeks. */
    private async isAlbumUnavailable(albumMbid: string, userId: string): Promise<boolean> {
        const UNAVAILABLE_RETRY_WEEKS = 4;
        const retryCutoff = subWeeks(new Date(), UNAVAILABLE_RETRY_WEEKS);

        const recentFailure = await prisma.unavailableAlbum.findFirst({
            where: {
                albumMbid,
                userId,
                weekStartDate: { gte: retryCutoff },
            },
        });

        if (recentFailure) {
            logger.debug(`[DiscoverySeeding] Album ${albumMbid} unavailable - failed within last ${UNAVAILABLE_RETRY_WEEKS} weeks`);
            return true;
        }

        return false;
    }
}

export const discoverySeeding = new DiscoverySeeding();
