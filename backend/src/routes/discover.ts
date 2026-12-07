import { randomUUID } from "crypto";
import { Router, type Response } from "express";
import { logger } from "../utils/logger";
import { requireAcquirePermission } from "../middleware/auth";
import { prisma } from "../utils/db";
import { listenBrainzService } from "../services/listenBrainz";
import { startOfWeek, endOfWeek } from "date-fns";
import { resolveViewWeek, weekBoundaryIso, WEEK_STARTS_ON } from "../lib/discoveryWeek";
import { cancelWeeklyJob, queueWeeklyJob, weeklyJobGenerating, withGenerateLock } from "../services/discovery/weeklyJob";
import { isLidarrConfigured } from "../services/lidarrClient";

import { requestScan } from "../workers/scanRequest";
import { getSystemSettings } from "../utils/systemSettings";
import { lidarrService } from "../services/lidarr";
import { discoverWeeklyService } from "../services/discoverWeekly";
import { otherSuggestionNeedsTag } from "../services/discovery/lidarrRemoval";
import { previewDiscoverArtists, requestDiscoverArtistCleanup } from "../services/discovery/discoverArtistCleanup";
import { createDiscoveryDownloadJob } from "../services/discovery/discoveryDownloadJob";
import { discoveryAlbumLifecycle, inClearTurn, returnToDiscover, takeIntoLibrary } from "../services/discovery/discoveryAlbumLifecycle";
import { findDiscoverAlbum, findScannedAlbum, recordedLidarrAlbumId, reportLidarrFailures, takeAlbumClaimTurn } from "../services/discovery/discoverClearing";
import { NameIndex, hasRealArtistId, relocateDiscoverAlbums, sameArtist, sameName } from "../services/discovery/discoverEvidence";
import { artistNamed, isArtistNamed } from "../services/artistIdentity";
import { LockHeldError, LockLostError, LockUnavailableError } from '../utils/lockErrors';
import { withArtistArtwork } from "../services/artwork";
import { limitField } from "./library/paging";
import { config } from "../config";
import { simpleDownloadManager } from "../services/simpleDownloadManager";
import * as downloadJobs from "../services/downloads/jobs";
import { failureReason } from "../services/downloads/failureReason";
import type { Prisma } from "@prisma/client";
import { PLAYABLE_DISCOVER_SONG, PLAYABLE_SONG } from "../utils/playableSong";
import { invalidRequest } from "../utils/errors";
import { plainNumberField, wholeNumberField } from "../utils/wholeNumber";
import { z } from "zod";

const albumBody = z.object({ albumId: z.string().min(1) });
const configBody = z.object({
    playlistSize: wholeNumberField.pipe(z.number().min(5).max(50).multipleOf(5)).optional(),
    maxRetryAttempts: wholeNumberField.pipe(z.number().min(1).max(10)).optional(),
    exclusionMonths: wholeNumberField.pipe(z.number().min(0).max(12)).optional(),
    downloadRatio: plainNumberField.pipe(z.number().min(1).max(2)).optional(),
    enabled: z.boolean().optional(),
});
const popularArtistsQuery = z.object({ limit: limitField(20) });
// A dry run unless `dryRun=false`.
const dryRunQuery = z.object({ dryRun: z.string().optional().transform((dryRun) => dryRun !== "false") });

const router = Router();

router.get("/batch-status", async (req, res) => {
    try {
        const userId = req.user!.id;

        const activeBatch = await prisma.discoveryBatch.findFirst({
            where: {
                userId,
                status: { in: ["downloading", "scanning"] },
            },
            include: {
                jobs: {
                    select: {
                        status: true,
                    },
                },
            },
            orderBy: { createdAt: "desc" },
        });

        if (!activeBatch) {
            logger.debug(`[Batch Status] User ${userId}: No active batch`);
            const latestTerminal = await prisma.discoveryBatch.findFirst({
                where: { userId, status: { in: ["completed", "failed"] } },
                // completedAt has no DB-level NOT NULL; a terminal batch missing
                // it would sort NULLS LAST under Postgres desc and be skipped.
                // Fall back to createdAt so it still ranks by creation time.
                orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
                select: { id: true, status: true },
            });
            // A generation still making its week has none yet. A queue that cannot be read says none is under way: a
            // client then stops waiting, and the week's own progress shows it if one starts.
            const generating = await weeklyJobGenerating(userId).catch((error) => {
                logger.warn(`[Batch Status] User ${userId}: could not read the generation queue:`, error);
                return false;
            });
            return res.json({
                active: false,
                status: null,
                progress: null,
                lastBatchId: latestTerminal?.id ?? null,
                lastBatchStatus: latestTerminal?.status ?? null,
                generating,
            });
        }

        const completedJobs = activeBatch.jobs.filter(
            (j) => downloadJobs.isCompleted(j.status)
        ).length;
        const failedJobs = activeBatch.jobs.filter(
            (j) => downloadJobs.isFailed(j.status)
        ).length;
        const totalJobs = activeBatch.jobs.length;
        const progress =
            totalJobs > 0
                ? Math.round(((completedJobs + failedJobs) / totalJobs) * 100)
                : 0;

        const response = {
            active: true,
            status: activeBatch.status,
            batchId: activeBatch.id,
            progress,
            completed: completedJobs,
            failed: failedJobs,
            total: totalJobs,
        };

        logger.debug(`[Batch Status] User ${userId}: batch ${activeBatch.id} ${activeBatch.status}, ${progress}%`);

        res.json(response);
    } catch (error) {
        logger.error("Get batch status error:", error);
        res.status(500).json({ error: "Failed to get batch status" });
    }
});

/**
 * Answers the lock errors of a route that runs under the person's generate lock: held 409, lost or unavailable 503,
 * each with its code. Answers false for any other error, which the route answers itself.
 */
function answerLockError(
    res: Response,
    error: unknown,
    what: string,
    messages: { held: string; unavailable: string },
): boolean {
    if (error instanceof LockHeldError) {
        res.status(409).json({ error: messages.held, code: "LOCK_CONFLICT" });
        return true;
    }
    // The lock expired or was taken over mid-request, so the check made under it may be stale: ask to try again.
    if (error instanceof LockLostError) {
        logger.warn(`${what} lost its lock:`, error);
        res.status(503).json({ error: messages.unavailable, code: "LOCK_LOST" });
        return true;
    }
    // Redis down says nothing about another request: it is a failure, not a conflict.
    if (error instanceof LockUnavailableError) {
        logger.error(`${what} could not take its lock:`, error);
        res.status(503).json({ error: messages.unavailable, code: "LOCK_UNAVAILABLE" });
        return true;
    }
    return false;
}

// Under the generate lock, so a generate cannot land between the cancel's reads and its sweeps: it would clear the
// cancel mark and queue the week just cancelled.
router.delete("/batch", async (req, res) => {
    const userId = req.user!.id;
    try {
        const result = await withGenerateLock(userId, async (signal) => {
            // First, and with no active week too: a generation still being put together has made none yet, and one
            // waiting on this lock reads the mark even if a database write below (stopAtLidarr's settle, failBatch's
            // week) throws. A queue fault is logged there and the reply says what the sweep reached.
            const { removed, running } = await cancelWeeklyJob(userId, signal);

            const activeBatches = await prisma.discoveryBatch.findMany({
                where: {
                    userId,
                    status: { in: ["downloading", "scanning"] },
                },
                include: {
                    jobs: true,
                },
                orderBy: { createdAt: "desc" },
            });

            const cancelledIds: string[] = [];
            let downloadJobsCancelled = 0;

            for (const batch of activeBatches) {
                signal.throwIfAborted();
                logger.debug(`[Discover Cancel] Processing batch ${batch.id}, status: ${batch.status}`);

                // A download already owing a stop keeps that debt, so a person's earlier remove stands. Filtered so
                // it is neither counted nor asked of Lidarr; `markStopOwed` covers a remove landing during the ask.
                const unfinished = batch.jobs.filter(
                    (j) => downloadJobs.isActive(j.status) && !downloadJobs.stopOwedOf(j)
                );
                // The downloads end first: if the settle write throws, the week stays active so pressing cancel
                // again finishes it. checkBatchCompletion may end the week meanwhile; the guarded write keeps
                // that ending. What Lidarr will not let go of stays open owing the stop, for the stuck-work check.
                const { letGo } = await simpleDownloadManager.stopAtLidarr(unfinished, {
                    reason: "Cancelled by user",
                    remove: false,
                });
                downloadJobsCancelled += letGo.length;
                logger.debug(`[Discover Cancel] Cancelled ${letGo.length} download jobs for batch ${batch.id}`);

                // A cancelled week produced no playlist -- it must not read as a successful empty week to /current.
                // Counted only when it now reads failed: a week the playlist build completed first stands, uncounted.
                if (await discoverWeeklyService.failBatchLeftFailed(batch.id, "Cancelled by user")) {
                    cancelledIds.push(batch.id);
                    logger.debug(`[Discover Cancel] Batch ${batch.id} ended failed`);
                } else {
                    logger.debug(`[Discover Cancel] Batch ${batch.id} ended before the cancel reached it`);
                }
            }

            return {
                batchesCancelled: cancelledIds.length,
                jobsCancelled: removed + running,
                downloadJobsCancelled,
                batchIds: cancelledIds,
            };
        });

        // Only when the cancel stopped nothing: downloads let go in a week the build completed first are reported.
        if (result.batchesCancelled === 0 && result.jobsCancelled === 0 && result.downloadJobsCancelled === 0) {
            return res.json({
                success: true,
                message: "No active batch to cancel",
                batchesCancelled: 0,
            });
        }

        logger.info(`[Discover Cancel] Complete: ${result.batchesCancelled} batches, ${result.jobsCancelled} Bull jobs, ${result.downloadJobsCancelled} download jobs`);

        res.json({ success: true, message: "Batch cancelled", ...result });
    } catch (error) {
        if (answerLockError(res, error, "[Discover Cancel]", {
            held: "Discover is busy with another request",
            unavailable: "Cancel is temporarily unavailable",
        })) return;
        logger.error("[Discover Cancel] Error:", error);
        res.status(500).json({ error: "Failed to cancel batch" });
    }
});

router.post("/generate", requireAcquirePermission, async (req, res) => {
    try {
        const userId = req.user!.id;

        // Use distributed lock to prevent race condition between check and queue
        const result = await withGenerateLock(
            userId,
            async (signal) => {
                const existingBatch = await prisma.discoveryBatch.findFirst({
                    where: {
                        userId,
                        status: { in: ["downloading", "scanning"] },
                    },
                });

                if (existingBatch) {
                    return {
                        conflict: true as const,
                        batchId: existingBatch.id,
                        status: existingBatch.status,
                    };
                }

                logger.debug(`[Discover] Queuing generation for user ${userId}`);

                // The batch check above is only good while the lock is: past a lost one, another request may have
                // queued.
                signal.throwIfAborted();
                return { conflict: false as const, ...(await queueWeeklyJob(userId, signal)) };
            },
        );

        if (result.conflict) {
            return res.status(409).json({
                error: "Generation already in progress",
                batchId: result.batchId,
                status: result.status,
            });
        }
        // A generation still waiting or running, perhaps one a cancel is stopping: a new one waits for it to end.
        if (result.underWay) return res.status(409).json({ error: "Generation already in progress" });

        res.json({
            message: "Discover Weekly generation started",
            jobId: result.jobId,
        });
    } catch (error) {
        if (answerLockError(res, error, "Discover generation", {
            held: "Generation already in progress",
            unavailable: "Generation is temporarily unavailable",
        })) return;

        logger.error('Unexpected error in discovery generation:', error);
        return res.status(500).json({
            error: 'An unexpected error occurred',
            code: 'INTERNAL_ERROR',
        });
    }
});

type UnavailableRow = Awaited<ReturnType<typeof prisma.unavailableAlbum.findMany>>[number];

/** Splits unavailable albums into those still missing and those that turned up since: a showing (ACTIVE or LIKED)
 * suggestion holds the release, or an album exists with its release id or with the same title (name fold) and
 * sameArtist (a namesake under another MusicBrainz id is not). Another edition is not the album asked for. */
async function unavailableStillMissing(
    userId: string,
    albums: UnavailableRow[],
): Promise<{ missing: UnavailableRow[]; turnedUp: UnavailableRow[] }> {
    if (albums.length === 0) return { missing: [], turnedUp: [] };
    const mbids = albums.map((a) => a.albumMbid).filter(Boolean);
    const [suggested, withMbid, everyAlbum] = await Promise.all([
        prisma.discoveryAlbum.findMany({
            where: { userId, rgMbid: { in: mbids }, status: { in: ["ACTIVE", "LIKED"] } },
            select: { rgMbid: true },
        }),
        prisma.album.findMany({ where: { rgMbid: { in: mbids } }, select: { rgMbid: true } }),
        prisma.album.findMany({ select: { title: true, artist: { select: { name: true, mbid: true } } } }),
    ]);
    const suggestedMbids = new Set(suggested.map((a) => a.rgMbid));
    const existingMbids = new Set(withMbid.map((a) => a.rgMbid));
    const byName = new NameIndex();
    for (const a of everyAlbum) byName.add(a.artist.name, a.artist.mbid, a.title);

    const missing: UnavailableRow[] = [];
    const turnedUp: UnavailableRow[] = [];
    for (const album of albums) {
        const found =
            suggestedMbids.has(album.albumMbid) ||
            existingMbids.has(album.albumMbid) ||
            byName.has(album.artistName, album.artistMbid, album.albumTitle);
        (found ? turnedUp : missing).push(album);
    }
    return { missing, turnedUp };
}

/**
 * The playable-song rule for a suggestion's songs: a liked suggestion's album is in the library now, any other's is
 * still a Discover album.
 */
const suggestionSongRule = (liked: boolean) => (liked ? PLAYABLE_SONG : PLAYABLE_DISCOVER_SONG);

type SuggestionRow = Awaited<ReturnType<typeof prisma.discoveryAlbum.findMany>>[number];

/** One song of a week's suggestion as GET /current lists it. */
function suggestionSong(
    suggestion: SuggestionRow,
    song: { id: string; title: string; duration: number; coverUrl: string | null },
) {
    return {
        id: song.id,
        title: song.title,
        artist: suggestion.artistName,
        album: suggestion.albumTitle,
        albumId: suggestion.rgMbid,
        isLiked: suggestion.status === "LIKED",
        likedAt: suggestion.likedAt,
        similarity: suggestion.similarity,
        tier: suggestion.tier,
        coverUrl: song.coverUrl,
        available: true,
        duration: song.duration,
    };
}

type SuggestionWithSongs = Prisma.DiscoveryAlbumGetPayload<{ include: { tracks: true } }>;
type RecordedSong = Awaited<ReturnType<typeof recordedSongs>>[number];
type StandIn = { song: { id: string; title: string; duration: number }; coverUrl: string | null };

/** One row per album: a kept album a later week suggested again shows once, as its liked suggestion when one is liked
 * (a like claims every row of the album, so this is only a row the like has not reached), else the later suggestion.
 * A row with no release id is never merged, as nothing says which album it is. */
function latestSuggestionOfEachAlbum<T extends { rgMbid: string; weekStartDate: Date; status: string }>(rows: T[]): T[] {
    // A liked row wins over any other; between two of the same kind, the later week wins.
    const before = (a: T, b: T) => {
        const likedA = a.status === "LIKED";
        const likedB = b.status === "LIKED";
        return likedA !== likedB ? likedB : a.weekStartDate < b.weekStartDate;
    };
    const latest = new Map<string, T>();
    for (const row of rows) {
        const seen = latest.get(row.rgMbid);
        if (!seen || before(seen, row)) latest.set(row.rgMbid, row);
    }
    return rows.filter((row) => !row.rgMbid || latest.get(row.rgMbid) === row);
}

/** The songs GET /current lists for the suggestions, in suggestion order, in a fixed number of queries. A suggestion
 * lists its recorded playable songs, else the first playable song, in track order, of its album (found by release id,
 * else by title and sameArtist). With neither, a suggestion of the shown week shows as pending (still downloading, or
 * nothing plays); a kept album from an earlier week is left out. */
async function suggestionSongs(suggestions: SuggestionWithSongs[], weekStart: Date) {
    // A liked suggestion's album is in the library now; any other's is a Discover album, never a library album of the
    // same name, so each kind is looked up under its own rule.
    const found = new Map<string, ReturnType<typeof suggestionSong>[]>();
    for (const liked of [true, false]) {
        const group = suggestions.filter((s) => (s.status === "LIKED") === liked);
        if (group.length > 0) for (const [id, songs] of await songsOfGroup(group, liked)) found.set(id, songs);
    }

    return suggestions.flatMap((s) => {
        const songs = found.get(s.id);
        if (songs && songs.length > 0) return songs;
        if (s.weekStartDate < weekStart) return [];
        // The album is not in the library yet (downloading or pending), or none of its songs can play.
        return [
            {
                ...suggestionSong(s, {
                    id: `pending-${s.id}`,
                    title: `${s.albumTitle} (pending import)`,
                    duration: 0,
                    coverUrl: null,
                }),
                available: false,
                isPending: true,
            },
        ];
    });
}

/**
 * The playable songs of suggestions that are all liked, or all not, by suggestion id: recorded songs, else the
 * stand-in.
 */
async function songsOfGroup(group: SuggestionWithSongs[], liked: boolean) {
    const rule = suggestionSongRule(liked);
    const ids = group.flatMap((s) => s.tracks.map((dt) => dt.trackId).filter((id): id is string => id !== null));
    const recorded = new Map<string, RecordedSong>((await recordedSongs(rule, ids)).map((song) => [song.id, song]));
    const recordedOf = (s: SuggestionWithSongs) =>
        s.tracks.flatMap((dt) => (dt.trackId && recorded.has(dt.trackId) ? [recorded.get(dt.trackId)!] : []));

    const needy = group.filter((s) => recordedOf(s).length === 0);
    const standIns = new Map<string, StandIn>();
    if (needy.length > 0) {
        const noId = needy.filter((s) => !s.rgMbid);
        const mbids = noId.map((s) => s.artistMbid).filter(hasRealArtistId);
        const matches = [
            { rgMbid: { in: needy.filter((s) => s.rgMbid).map((s) => s.rgMbid) } },
            // By artist: the one the suggestion names (by the identity key), or one with its real MusicBrainz id
            // however spelt. The title is compared below, by nameKey, which the database cannot do.
            ...(noId.length > 0
                ? [{ artist: { OR: [...noId.map((s) => artistNamed(s.artistName)), ...(mbids.length > 0 ? [{ mbid: { in: mbids } }] : [])] } }]
                : []),
        ];
        const albums = await prisma.album.findMany({
            where: { AND: [{ location: liked ? ("LIBRARY" as const) : ("DISCOVER" as const) }, { OR: matches }] },
            include: {
                artist: { select: { name: true, identityKey: true, mbid: true } },
                tracks: { where: rule, take: 1, orderBy: { trackNo: "asc" } },
            },
            orderBy: { id: "asc" },
        });
        for (const s of needy) {
            const album = s.rgMbid
                ? albums.find((a) => a.rgMbid === s.rgMbid)
                : albums.find(
                      (a) =>
                          sameName(a.title, s.albumTitle) &&
                          sameArtist({ artistMbid: a.artist.mbid, artistName: a.artist.name }, { artistMbid: s.artistMbid, artistName: s.artistName }, () => isArtistNamed(a.artist, s.artistName)),
                  );
            if (album && album.tracks.length > 0) standIns.set(s.id, { song: album.tracks[0], coverUrl: album.coverUrl });
        }
    }

    return new Map(
        group.map((s) => {
            const standIn = standIns.get(s.id);
            return [
                s.id,
                standIn
                    ? [suggestionSong(s, { ...standIn.song, coverUrl: standIn.coverUrl })]
                    : recordedOf(s).map((song) => suggestionSong(s, { ...song, coverUrl: song.album?.coverUrl ?? null })),
            ] as const;
        }),
    );
}

/** The recorded songs among `ids` that satisfy the playable-song rule, each with its album. */
function recordedSongs(rule: ReturnType<typeof suggestionSongRule>, ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.track.findMany({
        where: { AND: [rule, { id: { in: ids } }] },
        include: { album: { include: { artist: true } } },
    });
}

/** The week the listener's Discover page shows, from the calendar week and their latest completed batch. */
async function viewWeekFor(userId: string) {
    const latestBatch = await prisma.discoveryBatch.findFirst({
        where: { userId, status: "completed" },
        orderBy: { createdAt: "desc" },
        select: { weekStart: true },
    });
    return resolveViewWeek(startOfWeek(new Date(), { weekStartsOn: WEEK_STARTS_ON }), latestBatch?.weekStart ?? null);
}

router.get("/current", async (req, res) => {
    try {
        const userId = req.user!.id;

        const view = await viewWeekFor(userId);
        const weekStart = view.weekStart;
        const weekEnd = endOfWeek(view.weekOf, { weekStartsOn: WEEK_STARTS_ON });

        // The shown week's suggestions, and any album an earlier clear could not delete: it stays ACTIVE under its own
        // week, still a Discover album on disk, and stays here (liked too) until a clear removes or moves it. A clear
        // moves every liked row, so an older week's ACTIVE or LIKED row is always such an album.
        const rows = await prisma.discoveryAlbum.findMany({
            where: { userId, weekStartDate: { lte: weekStart }, status: { in: ["ACTIVE", "LIKED"] } },
            include: {
                tracks: true, // DiscoveryTrack records (trackId is just a string, not a relation)
            },
            orderBy: { downloadedAt: "asc" },
        });
        const discoveryAlbums = latestSuggestionOfEachAlbum(rows);

        const unavailableAlbums = await prisma.unavailableAlbum.findMany({
            where: {
                userId,
                weekStartDate: weekStart,
            },
            orderBy: [
                { originalAlbumId: "asc" }, // Group by original album
                { attemptNumber: "asc" }, // Then sort by attempt number
            ],
        });

        const tracks = await suggestionSongs(discoveryAlbums, weekStart);

        const { missing: filteredUnavailable } = await unavailableStillMissing(userId, unavailableAlbums);

        const unavailable = filteredUnavailable.map((album) => ({
            id: `unavailable-${album.id}`,
            title: album.albumTitle,
            artist: album.artistName,
            album: album.albumTitle,
            albumId: album.albumMbid,
            similarity: album.similarity,
            tier: album.tier,
            previewUrl: album.previewUrl,
            deezerTrackId: album.deezerTrackId,
            deezerAlbumId: album.deezerAlbumId,
            attemptNumber: album.attemptNumber,
            originalAlbumId: album.originalAlbumId,
            available: false,
        }));

        logger.debug(`[Discover] ${tracks.length} songs, ${unavailable.length} unavailable albums`);

        res.json({
            weekStart: weekBoundaryIso(view.weekOf),
            weekEnd: weekBoundaryIso(weekEnd),
            stale: view.stale,
            tracks,
            unavailable,
            totalCount: tracks.length,
            unavailableCount: unavailable.length,
        });
    } catch (error) {
        logger.error("Get current Discover Weekly error:", error);
        res.status(500).json({
            error: "Failed to get Discover Weekly playlist",
        });
    }
});

/** Takes Discover's tag off the Lidarr artist that owns the suggestion's Lidarr album record, and off no one else: the
 * album's stored Lidarr id, else the one Discover's suggestion or download job names (`rgMbids` are the ids the album
 * is known by). The tag stays while another current suggestion still needs it. */
async function untagAlbumOwner(
    suggestion: { id: string; artistName: string; artistMbid: string | null; albumTitle: string; rgMbid: string; lidarrAlbumId: number | null },
    rgMbids: string[],
): Promise<void> {
    const label = `${suggestion.artistName} - ${suggestion.albumTitle}`;
    try {
        const lidarrAlbumId = suggestion.lidarrAlbumId ?? (await recordedLidarrAlbumId(suggestion, rgMbids));
        const record = lidarrAlbumId === null ? null : await lidarrService.getAlbum(lidarrAlbumId);
        if (!record) {
            logger.warn(`[Discover] No Lidarr album record for ${label}; Discover's tag stays on every Lidarr artist`);
            return;
        }
        const tagId = await lidarrService.getOrCreateDiscoveryTag();
        if (tagId === null) {
            logger.warn(`[Discover] Lidarr has no Discover tag to remove for ${label}`);
            return;
        }
        const artist = await lidarrService.getArtistById(record.artistId);
        if (await otherSuggestionNeedsTag(suggestion, artist)) {
            logger.debug(`[Discover] Discover's tag stays on Lidarr artist ${record.artistId}: another current suggestion needs it (${label} kept)`);
            return;
        }
        if (await lidarrService.removeTagsFromArtist(record.artistId, [tagId])) {
            logger.debug(`   Removed discovery tag from Lidarr artist ${record.artistId} (owner of ${label})`);
        } else {
            logger.warn(`[Discover] Lidarr did not take Discover's tag off its artist ${record.artistId} for ${label}`);
        }
    } catch (e: any) {
        logger.warn(`[Discover] Discover's tag not removed for ${label}: ${e.message}`);
    }
}

// Likes a track, which marks its whole album to keep.
router.post("/like", async (req, res) => {
    try {
        const userId = req.user!.id;
        const body = albumBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { albumId } = body.data;

        const discoveryAlbum = await prisma.discoveryAlbum.findFirst({
            where: {
                userId,
                rgMbid: albumId,
                status: "ACTIVE",
            },
        });

        if (!discoveryAlbum) {
            return res
                .status(404)
                .json({ error: "Album not in active discovery" });
        }

        // Claim only ACTIVE rows, in the album's claim turn so a clear takes all of them or none; count 0 means a
        // clear claimed them first and the files are being removed (409). Every row of the album: a kept album a
        // later week suggested again has one per week.
        const claimed = await prisma.$transaction(async (tx) => {
            await takeAlbumClaimTurn(tx, userId, albumId);
            return tx.discoveryAlbum.updateMany({
                where: { userId, rgMbid: albumId, status: "ACTIVE" },
                data: { status: "LIKED", likedAt: new Date() },
            });
        });
        if (claimed.count === 0) {
            return res.status(409).json({
                error: "This album was just removed and can no longer be kept",
                code: "ALBUM_GONE",
            });
        }

        // Only Discover's copy: a listener's own library album of the same name must not take the like's mark, or an
        // unlike would send it to Discover.
        const dbAlbum = await findDiscoverAlbum(discoveryAlbum);

        // The album is the listener's first: Lidarr is slow and can fail, and neither undoes the like.
        if (dbAlbum) {
            await takeIntoLibrary(dbAlbum);
            logger.debug(
                `Added liked album to library: ${dbAlbum.artist.name} - ${dbAlbum.title} (matched from discovery)`
            );
        } else {
            logger.debug(
                `   [WARN] Could not find scanned album for: ${discoveryAlbum.artistName} - ${discoveryAlbum.albumTitle}`
            );
        }

        // The Discover tag comes off the Lidarr artist that owns this album's record, so cleanup does not delete the
        // artist. Only that artist: Lidarr artists sharing its name are other people's. When no record names the
        // album's Lidarr id, or Lidarr cannot find it, nobody is untagged. A failure is logged and the like stands.
        await untagAlbumOwner(discoveryAlbum, [...new Set([discoveryAlbum.rgMbid, ...(dbAlbum ? [dbAlbum.rgMbid] : [])])]);

        res.json({ success: true });
    } catch (error) {
        logger.error("Like discovery album error:", error);
        res.status(500).json({ error: "Failed to like album" });
    }
});

router.delete("/unlike", async (req, res) => {
    try {
        const userId = req.user!.id;
        const body = albumBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { albumId } = body.data;

        // In the clear turn: a clear running meanwhile would move the liked album to the library, or delete it once the
        // unlike made it ACTIVE again, while the unlike moved it back.
        const unliked = await inClearTurn(userId, async () => {
            const discoveryAlbum = await prisma.discoveryAlbum.findFirst({
                where: { userId, rgMbid: albumId, status: "LIKED" },
            });
            if (!discoveryAlbum) return false;

            // Every liked row of the album, as the like claimed every one.
            await prisma.discoveryAlbum.updateMany({
                where: { userId, rgMbid: albumId, status: "LIKED" },
                data: { status: "ACTIVE", likedAt: null },
            });

            // Back to Discover with the ownership the like gave it, unless another listener's like still keeps it.
            const dbAlbum = await findScannedAlbum(discoveryAlbum, "LIBRARY");
            if (dbAlbum) await returnToDiscover(dbAlbum, albumId);
            return true;
        });

        if (!unliked) return res.status(404).json({ error: "Album not liked" });
        res.json({ success: true });
    } catch (error) {
        if (error instanceof LockHeldError) {
            return res.status(409).json({ error: "a clear of your discover is running; try again when it is done" });
        }
        logger.error("Unlike discovery album error:", error);
        if (error instanceof LockUnavailableError) return res.status(500).json({ error: "kima could not reach redis" });
        res.status(500).json({ error: "Failed to unlike album" });
    }
});

// A retry's tally lands only while the week is still downloading: one that has left it (a cancel, a timeout, or the
// completion check's move to scanning) keeps the counts it left with. Progress only: no caller fails on it.
function writeRetryCounts(batchId: string, completedAlbums: number, failedAlbums: number) {
    return prisma.discoveryBatch.updateMany({
        where: { id: batchId, status: "downloading" },
        data: { completedAlbums, failedAlbums },
    });
}

router.post("/retry-unavailable", requireAcquirePermission, async (req, res) => {
    try {
        const userId = req.user!.id;

        // Under the generate lock, so a cancel or a generate cannot land between the active-week check and the
        // week this makes.
        const outcome = await withGenerateLock(userId, async (signal) => {
            const weekStart = (await viewWeekFor(userId)).weekStart;

            const activeBatch = await prisma.discoveryBatch.findFirst({
                where: {
                    userId,
                    status: { in: ["downloading", "scanning"] },
                },
            });

            if (activeBatch) {
                const body = { error: "A discovery batch is already in progress", batchId: activeBatch.id };
                return { kind: "reply" as const, reply: { status: 409, body } };
            }

            const unavailableAlbums = await prisma.unavailableAlbum.findMany({
                where: {
                    userId,
                    weekStartDate: weekStart,
                },
            });

            if (unavailableAlbums.length === 0) {
                const body = { success: true, queued: 0, message: "No unavailable albums to retry" };
                return { kind: "reply" as const, reply: { status: 200, body } };
            }

            // Albums that turned up since are deleted, not downloaded again (a duplicate import); one a download is
            // already working on, from any batch, is left alone.
            const inFlight = new Set(
                (await prisma.downloadJob.findMany({
                    where: { targetMbid: { in: unavailableAlbums.map((a) => a.albumMbid) }, status: { in: downloadJobs.ACTIVE_STATUSES } },
                    select: { targetMbid: true },
                })).map((j) => j.targetMbid)
            );
            const { missing, turnedUp } = await unavailableStillMissing(
                userId,
                unavailableAlbums.filter((album) => !inFlight.has(album.albumMbid)),
            );
            const retriableAlbums = missing;
            const staleIds = turnedUp.map((album) => album.id);

            // Delete stale UnavailableAlbum records so they don't reappear next retry
            if (staleIds.length > 0) {
                await prisma.unavailableAlbum.deleteMany({ where: { id: { in: staleIds } } });
                logger.info(`[Discover Retry] Cleared ${staleIds.length} stale unavailable records (already in library)`);
            }

            if (retriableAlbums.length === 0) {
                const message = inFlight.size > 0
                    ? "The unavailable albums are already downloading"
                    : "All unavailable albums are already in your library";
                return { kind: "reply" as const, reply: { status: 200, body: { success: true, queued: 0, message } } };
            }

            const musicPath = config.music.musicPath;

            signal.throwIfAborted();
            const batch = await prisma.$transaction(async (tx) => {
                const newBatch = await tx.discoveryBatch.create({
                    data: {
                        userId,
                        // An id of its own, so no generation queued before ids takes this week as the one it
                        // made. Can go with weekMadeBy's branch for those generations.
                        generationId: randomUUID(),
                        weekStart,
                        targetSongCount: retriableAlbums.length,
                        status: "downloading",
                        totalAlbums: retriableAlbums.length,
                        completedAlbums: 0,
                        failedAlbums: 0,
                        logs: [
                            {
                                timestamp: new Date().toISOString(),
                                level: "info",
                                message: `Retry: ${retriableAlbums.length} unavailable albums`,
                            },
                        ] as any,
                    },
                });

                for (const album of retriableAlbums) {
                    await createDiscoveryDownloadJob(tx, {
                        userId,
                        batchId: newBatch.id,
                        musicPath,
                        album,
                        similarity: album.similarity,
                        extraMetadata: { retryOfUnavailable: true },
                    });
                }

                // Delete unavailable records so they don't block re-evaluation
                await tx.unavailableAlbum.deleteMany({
                    where: {
                        userId,
                        weekStartDate: weekStart,
                    },
                });

                // A lock lost while the week was written rolls it back: a cancel may already hold the lock.
                signal.throwIfAborted();
                return newBatch;
            });
            return { kind: "made" as const, batch, retriableAlbums };
        });
        if (outcome.kind === "reply") return res.status(outcome.reply.status).json(outcome.reply.body);
        const { batch, retriableAlbums } = outcome;

        logger.info(`[Discover Retry] Created batch ${batch.id} with ${retriableAlbums.length} albums`);

        res.json({
            success: true,
            queued: retriableAlbums.length,
            batchId: batch.id,
            message: `Retrying ${retriableAlbums.length} unavailable albums`,
        });

        // Everything after the reply is the background function's, so a failure in it marks the batch failed below
        // instead of reaching this route's catch, which would answer a second time.
        (async () => {
            const { acquisitionService } = await import("../services/acquisitionService");
            const jobs = await prisma.downloadJob.findMany({
                where: { discoveryBatchId: batch.id },
            });
            let completed = 0;
            let failed = 0;

            // The week's ending aborts the album being fetched, within one watch poll; the watch stops with the loop.
            const weekWatch = discoverWeeklyService.watchWeekEnding(batch.id);
            try {
                for (const job of jobs) {
                    const metadata = job.metadata as any;
                    try {
                        const result = await acquisitionService.acquireAlbum(
                            {
                                albumTitle: metadata.albumTitle,
                                artistName: metadata.artistName,
                                mbid: metadata.albumMbid,
                            },
                            {
                                userId,
                                discoveryBatchId: batch.id,
                                existingJobId: job.id,
                                signal: weekWatch.signal,
                                // A cancelled week's album still waiting for its turn is never started.
                                stillOpen: () => downloadJobs.stillActive(job.id),
                            }
                        );

                        // A stopped answer's job is already settled with its reason: no success or failure of its own.
                        if (result.stopped) {
                            logger.info(`[Discover Retry] Stopped (${result.error}): ${metadata.artistName} - ${metadata.albumTitle}`);
                        } else if (result.success) {
                            completed++;
                        } else {
                            failed++;
                        }
                    } catch (error) {
                        logger.error(`[Discover Retry] Error acquiring ${metadata.albumTitle}:`, error);
                        failed++;
                        await downloadJobs.fail([job], failureReason(error))
                            .catch((failError) => logger.error(`[Discover Retry] Could not fail job ${job.id}:`, failError));
                    }

                    await writeRetryCounts(batch.id, completed, failed)
                        .catch((countError) => logger.warn(`[Discover Retry] Could not save counts for batch ${batch.id}:`, countError));
                }
            } finally {
                weekWatch.stop();
            }

            // checkBatchCompletion owns the rest: the Lidarr import wait, the completion
            // scan, buildFinalPlaylist, reconcile and the final status. If a job is still
            // pending, the batch waits for the webhook, scan or the 30-min stuck sweep.
            await writeRetryCounts(batch.id, completed, failed)
                .catch((countError) => logger.warn(`[Discover Retry] Could not save counts for batch ${batch.id}:`, countError));
            await discoverWeeklyService.checkBatchCompletion(batch.id);
            logger.info(`[Discover Retry] Batch ${batch.id} handed to completion flow: ${completed} ok, ${failed} failed`);
        })().catch(async (bgError) => {
            logger.error(`[Discover Retry] Background processing crashed for batch ${batch.id}:`, bgError);
            await discoverWeeklyService
                .failBatch(batch.id, "Retry processing crashed")
                .catch((endError) => logger.error(`[Discover Retry] Could not end batch ${batch.id} after the crash:`, endError));
        });
    } catch (error) {
        if (answerLockError(res, error, "[Discover Retry]", {
            held: "A discovery batch is already in progress",
            unavailable: "Retry is temporarily unavailable",
        })) return;
        logger.error("Retry unavailable albums error:", error);
        res.status(500).json({ error: "Failed to retry unavailable albums" });
    }
});

router.get("/config", async (req, res) => {
    try {
        const userId = req.user!.id;

        // A listener with no settings yet gets the schema's defaults, however many first reads arrive at once:
        // an empty-update upsert reads then creates, so it races; an insert that skips a duplicate does not.
        await prisma.userDiscoverConfig.createMany({ data: [{ userId }], skipDuplicates: true });
        const config = await prisma.userDiscoverConfig.findUniqueOrThrow({ where: { userId } });

        res.json(config);
    } catch (error) {
        logger.error("Get Discover Weekly config error:", error);
        res.status(500).json({ error: "Failed to get configuration" });
    }
});

router.patch("/config", async (req, res) => {
    try {
        const userId = req.user!.id;
        const body = configBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const changes = body.data;

        // A first save fills whatever it leaves out with the schema's defaults.
        const config = await prisma.userDiscoverConfig.upsert({
            where: { userId },
            create: { userId, ...changes },
            update: changes,
        });

        res.json(config);
    } catch (error) {
        logger.error("Update Discover Weekly config error:", error);
        res.status(500).json({ error: "Failed to update configuration" });
    }
});

router.get("/popular-artists", async (req, res) => {
    try {
        const asked = popularArtistsQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { limit } = asked.data;

        const chart = await listenBrainzService.getTopChartArtists(limit);
        // ListenBrainz charts carry no pictures; the artwork door finds them.
        const artists = await withArtistArtwork(
            chart,
            (a) => ({ name: a.name, mbid: a.mbid, interactive: true }),
            (a, image) => ({ ...a, image }),
        );

        res.json({ artists });
    } catch (error: any) {
        logger.error(
            "[Discover] Get popular artists error:",
            error?.message || error
        );
        // Return empty array instead of 500 - allows homepage to still render
        res.json({ artists: [] });
    }
});

// Clears the discovery playlist: liked albums move to the library and the rest are deleted.
router.delete("/clear", async (req, res) => {
    try {
        const userId = req.user!.id;
        logger.debug(`[Discover Clear] Clearing the playlist of user ${userId}`);

        const hadSuggestions = (await prisma.discoveryAlbum.count({ where: { userId, status: { in: ["ACTIVE", "LIKED"] } } })) > 0;
        const result = await discoveryAlbumLifecycle.clearDiscover(userId);

        try {
            await requestScan({ userId, source: "discover-cleanup" });
        } catch (scanError: any) {
            logger.warn(`[Discover Clear] Library scan could not be queued: ${scanError.message}`);
        }
        // Lidarr can take many seconds per artist, so the artists go after the answer, in their own run, which tells
        // the admins of any Lidarr refuses.
        try {
            await requestDiscoverArtistCleanup();
        } catch (queueError: any) {
            logger.warn(`[Discover Clear] Lidarr artist removal could not be queued: ${queueError.message}`);
        }

        logger.debug(
            `[Discover Clear] Done: ${result.moved} moved to library, ${result.deleted} deleted, ${result.orphansCleared} orphans cleaned`
        );

        // This clear tried every Lidarr album Discover holds, so it writes the listener's
        // tray row when any failed and clears the row when none did.
        await reportLidarrFailures(userId, result.lidarrFailed, { complete: true, renotify: true });

        res.json({
            success: true,
            message: hadSuggestions ? "Discovery playlist cleared" : "No discovery albums to clear",
            likedMoved: result.moved,
            activeDeleted: result.deleted,
            orphanedAlbumsDeleted: result.orphansCleared,
            // Albums no record names belong to no one, so only an admin is told of them here.
            lidarrFailed: req.user!.role === "admin" ? [...result.lidarrFailed, ...result.unnamedFailed] : result.lidarrFailed,
        });
    } catch (error: any) {
        if (error instanceof LockHeldError) {
            return res.status(409).json({ error: "a clear of your discover is already running" });
        }
        // A reason Kima knows is named; any other error's text is the server's own and stays in its log.
        const known =
            error instanceof LockUnavailableError ? "kima could not reach redis"
            : error instanceof LockLostError ? "kima lost its hold on the clear; clear again to finish it"
            : null;
        logger.error("Clear discovery playlist error:", error);
        res.status(500).json({ error: `the clear stopped: ${known ?? "a server error; the server log has the reason"}` });
    }
});

// Removes artists discovery added to Lidarr that nothing references any more, files included. Dry run unless
// ?dryRun=false. An artist survives if any user owns or liked their work, since Lidarr is shared. A real run is
// queued (Lidarr is slow per artist), answers once queued and reports in the admins' tray; a dry run answers now.
router.post("/cleanup-lidarr", async (req, res) => {
    try {
        const asked = dryRunQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { dryRun } = asked.data;

        if (!isLidarrConfigured(await getSystemSettings())) {
            return res.status(400).json({ error: "Lidarr not configured" });
        }

        if (!dryRun) {
            const notStarted = await requestDiscoverArtistCleanup();
            if (notStarted) return res.status(503).json({ error: `Discover's artists were not removed: ${notStarted}` });
            return res.status(202).json({ success: true, dryRun, started: true });
        }

        let preview;
        try {
            preview = await previewDiscoverArtists();
        } catch (error: any) {
            const reason = `Discover's artists could not be read from Lidarr: ${error?.message ?? String(error)}`;
            logger.warn(`[CLEANUP] ${reason}`);
            return res.status(502).json({ error: reason });
        }
        if (!preview) return res.status(400).json({ error: "Lidarr not configured" });

        res.json({
            success: true,
            dryRun,
            // The list that WOULD be removed; nothing was touched.
            removed: preview.removed,
            kept: preview.kept,
            errors: preview.errors,
            summary: {
                removed: preview.removed.length,
                kept: preview.kept.length,
                errors: preview.errors.length,
            },
        });
    } catch (error: any) {
        logger.error(`[CLEANUP] Lidarr cleanup error: ${error?.message ?? String(error)}`);
        res.status(500).json({ error: "Failed to cleanup Lidarr" });
    }
});

// Re-tags albums wrongly marked LIBRARY as DISCOVER and deletes their OwnedAlbum rows; liked and
// native library albums are left alone. DESTRUCTIVE. Dry run unless ?dryRun=false.
router.post("/fix-tagging", async (req, res) => {
    try {
        const asked = dryRunQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { dryRun } = asked.data;

        logger.debug(
            `\n[FIX-TAGGING] Starting album tagging repair (dryRun=${dryRun})...`
        );

        // The albums Discover's records say came from Discover, by exact match only (discoverEvidence).
        const relocated = await relocateDiscoverAlbums({ dryRun });
        const albumsFixed = relocated.length;
        const fixedArtists = [...new Set(relocated.map((a) => a.artist))];

        logger.debug(`[FIX-TAGGING] Complete: ${albumsFixed} albums ${dryRun ? "would move" : "moved"} to Discover`);

        res.json({
            success: true,
            dryRun,
            // In a dry run these are the counts that WOULD change; nothing was written.
            albumsFixed,
            fixedArtists,
        });
    } catch (error: any) {
        logger.error(`[FIX-TAGGING] Error: ${error?.message ?? String(error)}`);
        res.status(500).json({ error: "Failed to fix album tagging" });
    }
});

export default router;
