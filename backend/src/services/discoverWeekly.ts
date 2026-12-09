/**
 * Weekly discovery playlists: similar-artist recommendations by tier, albums
 * acquired through Lidarr or Soulseek, and tracks shown only once imported.
 */

import { randomUUID } from "crypto";
import { logger } from "../utils/logger";
import { failureReason } from "./downloads/failureReason";
import { artistNamed, isArtistNamed, isMbid, normalizeArtistName } from "./artistIdentity";
import { hasRealArtistId, sameArtist, sameName } from "./discovery/discoverEvidence";
import { titlesAgree } from "./albumIdentity";
import { nameWords } from "./nameFold";
import type { SeedArtist } from "./discovery/discoverySeeding";
import { prisma } from "../utils/db";
import { distributedLock } from "../utils/distributedLock";
import { LockHeldError } from "../utils/lockErrors";
import { notificationService } from "./notificationService";
import type { DiscoveryBatch, Prisma } from "@prisma/client";
import { LIBRARY_LOCATION } from "./libraryFilters";
import { removeFailedDownload } from "./lidarrRemovals";
import { findSimilarArtists, type SimilarArtist } from "./artistSimilarity";
import { IntegrationError } from "../utils/errors";
import { musicBrainzService } from "./musicbrainz";
import { failureCause, type Failure } from "../utils/outcome";
import { sourcePauseController } from "./sourcePauseController";
import { lockBatch, RUNNING_BATCH_STATUSES, STUCK_WEEK_LIMIT_MS, updateBatchStatus } from "./discovery/optimisticBatchUpdate";
import { removeDiscoverArtists, takeDiscoverArtistsTurn, type ArtistsTurn } from "./discovery/discoverArtistCleanup";
import { lidarrService } from "./lidarr";
import { isLidarrConfigured } from "./lidarrClient";
import { requestScan } from "../workers/scanRequest";
import { resolveGenerationWeekStart, weekStartKey } from "../lib/discoveryWeek";
import { getSystemSettings } from "../utils/systemSettings";
import { discoveryLogger } from "./discoveryLogger";
import {
    GenerationRefused, unlessWeeklyJobCancelled, weekMadeBy, weeklyJobCancelled, type Generation,
} from "./discovery/weeklyJob";
import { acquisitionService } from "./acquisitionService";
import { simpleDownloadManager } from "./simpleDownloadManager";
import {
    discoveryBatchLogger,
    discoveryAlbumLifecycle,
    discoverySeeding,
    createDiscoveryDownloadJob,
} from "./discovery";
import { shuffleArray } from "../utils/shuffle";
import { config as appConfig } from "../config";
import { eventBus } from "./eventBus";
import * as downloadJobs from "./downloads/jobs";
import { PLAYABLE_DISCOVER_SONG } from "../utils/playableSong";

interface RecommendedAlbum {
    artistName: string;
    artistMbid?: string;
    albumTitle: string;
    albumMbid: string;
    similarity: number;
    tier?: "high" | "medium" | "explore" | "wildcard";
}

// Share of each playlist taken from each similarity tier (the tiers' scores are in TIER_THRESHOLDS).
const TIER_DISTRIBUTION = {
    high: 0.3,
    medium: 0.4,
    explore: 0.2,
    wildcard: 0.1, // deep cuts, for variety
};

// Tier thresholds over similar-artist scores (0.5 to 0.95 from the sources, moved at most 0.1 by the
// library's re-rank; artistSimilarity.ts).
const TIER_THRESHOLDS = {
    high: 0.65,
    medium: 0.50,
    explore: 0.35,
    deepCutMin: 0.20, // deep cuts score 0.20 to 0.35
    deepCutMax: 0.35,
};

/** The tier a similar-artist score falls in (TIER_THRESHOLDS). */
function getTierFromSimilarity(
    similarity: number
): "high" | "medium" | "explore" | "wildcard" {
    if (similarity >= TIER_THRESHOLDS.high) return "high";
    if (similarity >= TIER_THRESHOLDS.medium) return "medium";
    if (similarity >= TIER_THRESHOLDS.explore) return "explore";
    return "wildcard";
}

/** What a week's Discover album record says about the album, as built and as reconciled. */
function discoveryAlbumDetails(
    album: { title: string; artist: { name: string; mbid: string | null } },
    lidarrAlbumId: number | null | undefined,
    similarity: number,
    tier: string,
) {
    return {
        artistName: album.artist.name,
        artistMbid: album.artist.mbid,
        albumTitle: album.title,
        lidarrAlbumId,
        similarity,
        tier,
    };
}

/**
 * A stuck timeout fails a batch's waiting or running downloads with `error`, told as failures, stops their work here,
 * then asks Lidarr to let go of them (`failAndStopAtLidarr`). A throw from Lidarr is logged.
 */
async function failBatchDownloads(batchId: string, error: string): Promise<void> {
    const active = await downloadJobs.findActiveInWeeks([batchId]);
    await simpleDownloadManager.failAndStopAtLidarr(active, error, `[BATCH ${batchId}] timed out;`);
}

/** Set on a scanning batch whose scan was re-asked, so it is re-asked at most once. */
const SCAN_RETRY_MARK = "scan-retry-queued";

/**
 * The lock a try starting a week's pending downloads holds, renewed while it runs, so a rerun alongside it does not
 * start them again. Lost only if Redis is out past the TTL; each album then still goes to the one try that claimed
 * it (`claimWeekPending`).
 */
export const weekDownloadsLockKey = (batchId: string) => `discover:week-downloads:${batchId}`;
const WEEK_DOWNLOADS_LOCK_TTL_MS = 30_000;
/** Longer than the TTL, so a rerun outlasts the lock of a try that died holding it. */
const WEEK_DOWNLOADS_LOCK_WAIT_MS = 45_000;
/** How often the work of a week (its downloads, or a tray retry's albums) asks whether the week is still running. */
export const WEEK_END_POLL_MS = 3_000;

/**
 * Whether a music source the recommender asked (ListenBrainz, Deezer, MusicBrainz) failed in a way asking again could
 * change, or was paused, so finding nothing proves nothing and the generation is tried again.
 */
interface SourcesAsked {
    unanswered: boolean;
}
/** MusicBrainz refusals of Kima itself, not of the question asked: asking again later can still answer it. */
const REFUSES_KIMA = new Set(["HTTP_401", "HTTP_403"]);
/** Whether a failed MusicBrainz answer leaves the question unanswered: all but a refusal of the question itself. */
const leavesUnanswered = (failure: Failure) => failure.kind !== "permanent" || REFUSES_KIMA.has(failure.error.code);

/**
 * Thrown inside a generation its owner cancelled; the generation answers cancelled. A catch on its way out rethrows
 * it, or the cancel would read as a source that did not answer.
 */
class GenerationCancelled extends Error {}
/** Throws `GenerationCancelled` once the person has cancelled: at each step and before each artist's lookup. */
const stopIfCancelled = async (userId: string) => {
    if (await weeklyJobCancelled(userId)) throw new GenerationCancelled("Cancelled by user");
};
/** A lookup that threw left its question unanswered; a cancel thrown through it goes on out. */
const lookupThrew = (asked: SourcesAsked, error: unknown) => {
    if (error instanceof GenerationCancelled) throw error;
    asked.unanswered = true;
};
const SOURCES_DOWN = "Discover's music sources (ListenBrainz, Deezer, MusicBrainz) did not answer. Try again later";

/** Why a week's acquisitions abort: the week left running while they were under way. */
class WeekEnded extends Error {
    constructor(batchId: string) {
        super(`Discover week ${batchId} ended`);
        this.name = "WeekEnded";
    }
}

/** What an acquisition answers when its week's own stop aborted it: its job is already settled with the reason. */
const weekStopped = (weekEnded: AbortSignal, error: unknown) => {
    if (!weekEnded.aborted || error !== weekEnded.reason) throw error;
    return { success: false, stopped: true as const, error: "Discover week ended" };
};

/** A retry's tally lands only while the week is still downloading: one that has left it (a cancel, a timeout, or the
 * completion check's move to scanning) keeps the counts it left with. Progress only: no caller fails on it. */
function writeRetryCounts(batchId: string, completedAlbums: number, failedAlbums: number) {
    return prisma.discoveryBatch.updateMany({
        where: { id: batchId, status: "downloading" },
        data: { completedAlbums, failedAlbums },
    });
}

const CANCELLED_GENERATION = { success: false, cancelled: true, batchId: null, downloadsQueued: 0 } as const;
/** A generation's answer once its week is made: the week, and how many downloads this try started. */
const madeWeek = (batchId: string, downloadsQueued: number) =>
    ({ success: true, cancelled: false as const, batchId, downloadsQueued });

/**
 * What storing a week's playlist answers: its counts, or not stored when the week's ending already ran (no songs, or
 * it left running first).
 */
type StoredPlaylist = { stored: true; albumCount: number; trackCount: number } | { stored: false };

/** A batch as `checkStuckBatches` reads it: the row with its download jobs. */
type StuckBatch = Prisma.DiscoveryBatchGetPayload<{ include: { jobs: true } }>;

/** Why a failed week ended (`week`, its log and row) and why its running downloads stopped (`downloads`). */
type FailedWeekReasons = { week: string; downloads: string };

/** The artist a download job is for: its column, else the id its metadata recorded. */
const jobArtistMbid = (job: { artistMbid: string | null; metadata: unknown }): string | null =>
    job.artistMbid ?? (job.metadata as { artistMbid?: string | null } | null)?.artistMbid ?? null;

/** The months a listener's past picks stay out of new weeks: their `exclusionMonths` (6 until they save one). */
async function exclusionMonthsOf(userId: string): Promise<number> {
    const userConfig = await prisma.userDiscoverConfig.findUnique({ where: { userId } });
    return userConfig?.exclusionMonths ?? 6;
}

/** Keeps a pick out of the listener's new weeks until `exclusionMonths` from now; 0 writes no exclusion. */
async function excludePick(
    tx: Prisma.TransactionClient,
    userId: string,
    exclusionMonths: number,
    album: { rgMbid: string; title: string; artist: { name: string } },
): Promise<void> {
    if (exclusionMonths <= 0) return;
    const expiresAt = new Date();
    expiresAt.setMonth(expiresAt.getMonth() + exclusionMonths);
    await tx.discoverExclusion.upsert({
        where: { userId_albumMbid: { userId, albumMbid: album.rgMbid } },
        create: { userId, albumMbid: album.rgMbid, artistName: album.artist.name, albumTitle: album.title, expiresAt },
        update: { lastSuggestedAt: new Date(), expiresAt },
    });
}

class DiscoverWeeklyService {
    // The songs whose files are there and were read, on the DISCOVER album an artist and title name by `nameKey` (case,
    // accents and punctuation do not matter). The artist is the one named, or the one with the same real MusicBrainz id
    // however it is spelt; a namesake under another id is not (sameArtist).
    private async findDiscoverTracksByName(artistName: string, albumTitle: string, artistMbid?: string | null) {
        const albums = await prisma.album.findMany({
            where: {
                location: "DISCOVER",
                artist: { OR: [artistNamed(artistName), ...(hasRealArtistId(artistMbid) ? [{ mbid: artistMbid }] : [])] },
            },
            select: { id: true, title: true, artist: { select: { name: true, identityKey: true, mbid: true } } },
        });
        // The name matched by the identity key stands in for sameArtist's name test; the ids decide a namesake.
        const albumIds = albums
            .filter(
                (a) =>
                    sameName(a.title, albumTitle) &&
                    sameArtist({ artistMbid: a.artist.mbid, artistName: a.artist.name }, { artistMbid, artistName }, () => isArtistNamed(a.artist, artistName)),
            )
            .map((a) => a.id);
        if (albumIds.length === 0) return [];
        return prisma.track.findMany({
            where: { AND: [PLAYABLE_DISCOVER_SONG, { albumId: { in: albumIds } }] },
            include: { album: { include: { artist: true } } },
        });
    }

    // A Discover album's playable songs (only albums filed as Discover: a library album of the same name is the
    // listener's own): by release-group id, then by artist and title ignoring case and accents, then by the artist's
    // normalised name for Unicode and special characters. A namesake (another real MusicBrainz id than `artistMbid`) is
    // never the artist (sameArtist).
    private async discoverAlbumTracks(c: { albumMbid?: string | null; artistName?: string; artistMbid?: string | null; albumTitle?: string }): Promise<any[]> {
        if (c.albumMbid) {
            const byId = await prisma.track.findMany({
                where: { AND: [PLAYABLE_DISCOVER_SONG, { album: { rgMbid: c.albumMbid } }] },
                include: { album: { include: { artist: true } } },
            });
            if (byId.length > 0) return byId;
        }
        if (!c.artistName || !c.albumTitle) return [];

        const byName = await this.findDiscoverTracksByName(c.artistName, c.albumTitle, c.artistMbid);
        if (byName.length > 0) return byName;

        // On the full normalised name when it has several words: a first word like "the" or "dj" matches too much.
        // The name is compared here, since the database folds case for ASCII only.
        const artistTokens = nameWords(c.artistName).split(" ").filter(Boolean);
        const artistSearchTerm = artistTokens.length > 1 ? artistTokens.join(" ") : artistTokens[0];
        if (!artistSearchTerm) return [];
        const discoverAlbums = await prisma.album.findMany({
            where: { location: "DISCOVER" },
            select: { id: true, title: true, artist: { select: { name: true, mbid: true } } },
            orderBy: { title: "asc" },
        });
        const artistAlbumIds = discoverAlbums
            .filter(
                (a) =>
                    sameArtist(
                        { artistMbid: a.artist.mbid, artistName: a.artist.name },
                        { artistMbid: c.artistMbid, artistName: c.artistName },
                        (albumArtist) => nameWords(albumArtist).includes(artistSearchTerm),
                    ) && titlesAgree(a.title, c.albumTitle!),
            )
            .slice(0, 20)
            .map((a) => a.id);
        const album = await prisma.album.findFirst({
            where: { id: { in: artistAlbumIds }, tracks: { some: PLAYABLE_DISCOVER_SONG } },
            include: { artist: true, tracks: { where: PLAYABLE_DISCOVER_SONG } },
            orderBy: { title: "asc" },
        });
        return album ? album.tracks.map((t) => ({ ...t, album: { ...album, artist: album.artist } })) : [];
    }

    /**
     * Makes the person's week and starts its downloads. A rerun of a generation (`generationId`) that made its week
     * clears and makes nothing, and starts that week's downloads still pending while it is downloading. A refusal
     * trying again cannot change throws `GenerationRefused`; finding nothing while a music source did not answer is
     * not one, and neither is a settings read that failed.
     */
    async generatePlaylist(generation: Generation) {
        const { userId, generationId } = generation;
        const logPath = discoveryLogger.start(userId);
        discoveryLogger.info(`Log file: ${logPath}`);
        // Held from the artist removal until the batch records this week's albums: before then nothing marks their
        // artists as in use, so a queued artist run must wait (discoverArtistCleanup).
        let artistsTurn: ArtistsTurn | null = null;

        try {
            // Ahead of the configuration check: a week this generation made stands whatever the settings say now.
            const madeBefore = await weekMadeBy(generation);
            if (madeBefore) {
                discoveryLogger.info(`This generation made batch ${madeBefore.id} already; carrying on with it`);
                return await this.carryOnWeek(madeBefore);
            }

            // Here and at each step, so a cancelled generation stops within a lookup and its reruns clear nothing;
            // unlessWeeklyJobCancelled's read is the one that counts.
            await stopIfCancelled(userId);

            discoveryLogger.section("CONFIGURATION CHECK");

            const weekStart = resolveGenerationWeekStart(new Date());

            const config = await prisma.userDiscoverConfig.findUnique({
                where: { userId },
            });

            if (!config || !config.enabled) {
                discoveryLogger.error("Discovery Weekly not enabled for user");
                discoveryLogger.end(false, "Not enabled");
                throw new GenerationRefused("Discover Weekly is turned off in your Discover settings");
            }
            // Checked before `processBeforeGeneration` clears last week: with nowhere to download from, every album
            // would fail. Standing, as `ACQUIRE_REFUSED` is: told once, it holds until an admin sets a source up.
            if (!(await acquisitionService.hasDownloadSource())) {
                discoveryLogger.end(false, "No download source");
                throw new GenerationRefused(
                    "Discover has nowhere to download albums from: an admin needs to set up Soulseek or Lidarr in settings",
                    { standing: true },
                );
            }

            const downloadRatio = config.downloadRatio ?? 1.3;

            discoveryLogger.table({
                "Target Songs": config.playlistSize,
                "Download Ratio": `${downloadRatio}x`,
                "Week Start": weekStartKey(weekStart),
            });

            // Likes from last week decide which albums stay before new ones are picked.
            discoveryLogger.section("PROCESSING PREVIOUS WEEK");
            artistsTurn = await takeDiscoverArtistsTurn();
            await stopIfCancelled(userId);
            await discoveryAlbumLifecycle.processBeforeGeneration(userId, artistsTurn);

            const targetCount = config.playlistSize;

            await stopIfCancelled(userId);
            discoveryLogger.section("STEP 1: SEED ARTISTS");
            const seeds = await discoverySeeding.getSeedArtists(userId);
            if (seeds.length === 0) {
                discoveryLogger.error(
                    "No seed artists found - need listening history"
                );
                discoveryLogger.end(false, "No seed artists");
                throw new GenerationRefused(
                    "Discover needs some listening history to pick from. Play music from your library, then try again"
                );
            }
            discoveryLogger.success(`Found ${seeds.length} seed artists:`);
            discoveryLogger.list(
                seeds.map(
                    (s) => `${s.name}${s.mbid ? ` (${s.mbid})` : " (no MBID)"}`
                )
            );

            discoveryLogger.section("STEP 2: SIMILAR ARTISTS");
            const asked: SourcesAsked = { unanswered: false };
            const similarArtistsMap = await this.prefetchSimilarArtists(userId, seeds, asked);
            discoveryLogger.success(
                `Cached ${similarArtistsMap.size} similar artist sets`
            );
            for (const [key, similar] of similarArtistsMap.entries()) {
                const seedName =
                    seeds.find((s) => s.mbid === key || s.name === key)?.name ||
                    key;
                discoveryLogger.write(
                    `  ${seedName}: ${similar.length} similar artists`,
                    1
                );
            }

            // Request more albums than the target: some downloads fail.
            const albumsToRequest = Math.ceil(targetCount * downloadRatio);

            await stopIfCancelled(userId);
            discoveryLogger.section(
                "STEP 3: ALBUM RECOMMENDATIONS (Multi-Strategy)"
            );
            discoveryLogger.info(
                `Requesting ${albumsToRequest} albums (${downloadRatio}x target of ${targetCount}) to account for failures`
            );

            const recommended = await this.findRecommendedAlbumsMultiStrategy(
                seeds,
                similarArtistsMap,
                albumsToRequest, // Request more albums!
                userId,
                asked
            );

            if (recommended.length === 0) {
                discoveryLogger.error(
                    "No recommendations found after filtering"
                );
                discoveryLogger.end(false, "No recommendations found");
                if (asked.unanswered) throw new IntegrationError(SOURCES_DOWN, "discover", true);
                throw new GenerationRefused("No new albums were found from your listening history. Try again after more listening");
            }

            const minRecommendations = targetCount;
            if (recommended.length < minRecommendations) {
                discoveryLogger.warn(
                    `Only ${recommended.length} recommendations found, need at least ${minRecommendations} for ${targetCount} unique albums`
                );
                discoveryLogger.warn(
                    "Consider expanding seed artists or playing more music"
                );
                await discoveryBatchLogger.warn(
                    "threshold-check",
                    `Low recommendations: ${recommended.length}/${minRecommendations} minimum (target: ${targetCount} unique albums)`
                );
            }

            discoveryLogger.success(
                `${recommended.length} albums recommended for download`
            );
            discoveryLogger.list(
                recommended.map(
                    (r) =>
                        `${r.artistName} - ${r.albumTitle} (similarity: ${(
                            r.similarity * 100
                        ).toFixed(0)}%)`
                )
            );

            discoveryLogger.section("STEP 4: CREATE BATCH & JOBS");

            const musicPath = appConfig.music.musicPath;

            // Under the generate lock, so a cancel cannot land between reading its mark and making the week. What ran
            // before this (last week's clear, the lookups) stays done.
            const made = await unlessWeeklyJobCancelled(userId, (signal) => prisma.$transaction(async (tx) => {
                // A run of this generation alongside this one (BullMQ's stall check reruns a job it thinks died) made
                // the week while this one looked for albums. The generate lock keeps the two makings apart; the
                // unique generationId refuses a second week should the lock have been lost.
                const madeAlongside = await weekMadeBy(generation, tx);
                if (madeAlongside) return { batch: madeAlongside, madeHere: false };

                const newBatch = await tx.discoveryBatch.create({
                    data: {
                        userId,
                        generationId,
                        weekStart,
                        targetSongCount: targetCount,
                        status: "downloading",
                        totalAlbums: recommended.length,
                        completedAlbums: 0,
                        failedAlbums: 0,
                        logs: [
                            {
                                timestamp: new Date().toISOString(),
                                level: "info",
                                message: `Started with ${recommended.length} albums to download`,
                            },
                        ] as any,
                    },
                });
                discoveryLogger.success(`Created batch: ${newBatch.id}`);

                for (const album of recommended) {
                    const similarity =
                        typeof album.similarity === "number" &&
                        !isNaN(album.similarity)
                            ? album.similarity
                            : 0.5;

                    const existingJob = await tx.downloadJob.findFirst({
                        where: {
                            userId,
                            targetMbid: album.albumMbid,
                            status: { in: downloadJobs.ACTIVE_STATUSES },
                        },
                    });

                    if (existingJob) {
                        logger.debug(
                            `   Skipping job: ${album.artistName} - ${album.albumTitle} (already in queue: ${existingJob.id})`
                        );
                        continue;
                    }

                    logger.debug(
                        `   Creating job: ${album.artistName} - ${album.albumTitle} (similarity: ${similarity}, tier: ${album.tier})`
                    );

                    await createDiscoveryDownloadJob(tx, {
                        userId,
                        batchId: newBatch.id,
                        musicPath,
                        album,
                        similarity,
                    });
                }

                // A lock lost while the week was written rolls it back: a cancel may already hold the lock.
                signal.throwIfAborted();
                return { batch: newBatch, madeHere: true };
            }));
            if (made.cancelled) {
                discoveryLogger.warn("Cancelled by user before the week was made");
                discoveryLogger.end(false, "Cancelled by user");
                return CANCELLED_GENERATION;
            }
            await artistsTurn.release();
            artistsTurn = null;
            if (!made.value.madeHere) {
                discoveryLogger.info(`A run of this generation alongside made batch ${made.value.batch.id}`);
                return await this.carryOnWeek(made.value.batch);
            }
            discoveryLogger.success(
                `Created ${recommended.length} download jobs`
            );
            // The week is made, so an earlier failure's tray notice no longer applies; a failure to clear it throws,
            // and the rerun's carryOnWeek clears it.
            await notificationService.resolveDiscoverGenerationFailed(userId);
            return await this.startWeekDownloads(made.value.batch);
        } catch (error: any) {
            if (error instanceof GenerationCancelled) {
                discoveryLogger.end(false, error.message);
                return CANCELLED_GENERATION;
            }
            discoveryLogger.error(`Generation failed: ${error.message}`);
            discoveryLogger.end(false, error.message);
            throw error;
        } finally {
            await artistsTurn?.release();
        }
    }

    /**
     * A week this generation made already: its downloads still pending start while it is downloading, unless the
     * generation was cancelled (the cancel ends the week).
     */
    private async carryOnWeek(batch: DiscoveryBatch) {
        await stopIfCancelled(batch.userId); // the cancel ends the week
        await notificationService.resolveDiscoverGenerationFailed(batch.userId); // as for a week just made
        if (batch.status !== "downloading") {
            discoveryLogger.end(true, `Batch ${batch.id} is ${batch.status}; nothing to start`);
            return madeWeek(batch.id, 0);
        }
        return this.startWeekDownloads(batch);
    }

    /**
     * Starts the week's downloads still pending, once the week is made. Held under the week's downloads lock: a rerun
     * alongside a try still starting them waits until it has, and finds only what it left pending. A lock still held
     * past its wait is renewed by a try that is alive, so they are left to it. A try that lost the lock keeps going,
     * so each album is claimed by the one try that hands it over (`claimWeekPending`).
     */
    private async startWeekDownloads(batch: DiscoveryBatch) {
        let lockTaken = false;
        try {
            return await distributedLock.withLock(
                weekDownloadsLockKey(batch.id),
                WEEK_DOWNLOADS_LOCK_TTL_MS,
                () => {
                    lockTaken = true;
                    return this.startPendingDownloads(batch);
                },
                { waitMs: WEEK_DOWNLOADS_LOCK_WAIT_MS },
            );
        } catch (error) {
            // Only this lock's own refusal; a held lock met inside the work is that work's failure.
            if (lockTaken || !(error instanceof LockHeldError)) throw error;
            discoveryLogger.end(true, `Another try is starting batch ${batch.id}'s downloads; left to it`);
            return madeWeek(batch.id, 0);
        }
    }

    private async startPendingDownloads(batch: DiscoveryBatch) {
        discoveryLogger.section("STEP 5: START DOWNLOADS");

        // A try that lost the week's downloads lock may still be running beside this one: each pending album goes to
        // the try that claims it, and a week album's tray retry replacement is made claimed (`retryAlbum`). A claim
        // whose reply is lost leaves its albums pending for the stuck-week timeout.
        const claimToken = randomUUID();
        const jobs = await downloadJobs.claimWeekPending(batch.id, claimToken);
        return this.whileWeekRuns(batch.id, (weekEnded) => this.acquireWeekAlbums(batch, jobs, claimToken, weekEnded));
    }

    /**
     * Runs `work` with a signal that aborts once the week no longer reads running (or is gone), asked every
     * `WEEK_END_POLL_MS` until `work` settles. A read that throws is not an ending: the next one asks again. An
     * album can run on for up to one poll after the week ends.
     */
    private async whileWeekRuns<T>(batchId: string, work: (weekEnded: AbortSignal) => Promise<T>): Promise<T> {
        const ending = new AbortController();
        let stopped = false;
        let timer: NodeJS.Timeout | undefined;
        const ask = async () => {
            try {
                const status = await this.weekStatus(batchId);
                if (stopped) return;
                if (!status || !RUNNING_BATCH_STATUSES.includes(status)) {
                    ending.abort(new WeekEnded(batchId));
                    return;
                }
            } catch (error: any) {
                logger.warn(`[BATCH ${batchId}] Could not read whether the week is still running: ${error?.message ?? error}`);
            }
            if (!stopped) timer = setTimeout(ask, WEEK_END_POLL_MS);
        };
        timer = setTimeout(ask, WEEK_END_POLL_MS);
        try {
            return await work(ending.signal);
        } finally {
            stopped = true;
            clearTimeout(timer);
        }
    }

    /**
     * Works the week a tray retry made, once the route has answered: acquires its albums one after another, each with
     * the week's own signal (so the week's ending stops the one in flight and the rest never start), saves the tally
     * while the week is downloading, and hands it to `checkBatchCompletion`. Never throws: a failure it cannot
     * absorb ends the week through `failBatch`.
     */
    async workRetryWeek(batch: { id: string; userId: string }): Promise<void> {
        try {
            const jobs = await prisma.downloadJob.findMany({ where: { discoveryBatchId: batch.id }, orderBy: { createdAt: "asc" } });
            let completed = 0;
            let failed = 0;
            const saveTally = () =>
                writeRetryCounts(batch.id, completed, failed).catch((countError) =>
                    logger.warn(`[Discover Retry] Could not save counts for batch ${batch.id}:`, countError));

            await this.whileWeekRuns(batch.id, async (weekEnded) => {
                for (const job of jobs) {
                    const metadata = job.metadata as any;
                    try {
                        const result = await this.acquireJobAlbum(batch, job, weekEnded);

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

                    await saveTally();
                }
            });

            // checkBatchCompletion owns the rest: the Lidarr import wait, the completion
            // scan, buildFinalPlaylist, reconcile and the final status. If a job is still
            // pending, the batch waits for the webhook, scan or the 30-min stuck sweep.
            await saveTally();
            await this.checkBatchCompletion(batch.id);
            logger.info(`[Discover Retry] Batch ${batch.id} handed to completion flow: ${completed} ok, ${failed} failed`);
        } catch (bgError) {
            logger.error(`[Discover Retry] Background processing crashed for batch ${batch.id}:`, bgError);
            await this.failBatch(batch.id, "Retry processing crashed")
                .catch((endError) => logger.error(`[Discover Retry] Could not end batch ${batch.id} after the crash:`, endError));
        }
    }

    /**
     * Acquires one job's album for its week. `weekEnded` stops it, and `stillOpen` is asked once the album has its
     * turn: a cancel of the week or of this job alone ends it. The week's own stop answers `stopped`, the job already
     * settled; any other error is thrown.
     */
    private async acquireForWeek(
        week: { id: string; userId: string },
        job: { id: string },
        album: { albumTitle: string; artistName: string; mbid?: string },
        weekEnded: AbortSignal
    ) {
        try {
            return await acquisitionService.acquireAlbum(album, {
                userId: week.userId,
                discoveryBatchId: week.id,
                existingJobId: job.id,
                signal: weekEnded,
                stillOpen: () => downloadJobs.stillActive(job.id),
            });
        } catch (error) {
            return weekStopped(weekEnded, error);
        }
    }

    private acquireJobAlbum(batch: { id: string; userId: string }, job: { id: string; metadata: unknown }, weekEnded: AbortSignal) {
        const metadata = job.metadata as any;
        return this.acquireForWeek(
            batch, job, { albumTitle: metadata.albumTitle, artistName: metadata.artistName, mbid: metadata.albumMbid }, weekEnded);
    }

    /**
     * Acquires the replacement a tray retry made of a week's album, under that week's stop: the week leaving running
     * answers `stopped` at once, from a queue wait or a search, and the replacement is already settled by the ending.
     */
    retryWeekAlbum(
        job: { id: string; userId: string; discoveryBatchId: string },
        album: { albumTitle: string; artistName: string; mbid?: string }
    ) {
        const week = { id: job.discoveryBatchId, userId: job.userId };
        return this.whileWeekRuns(week.id, (weekEnded) => this.acquireForWeek(week, job, album, weekEnded));
    }

    /** Soulseek's carry-on of a week's album Lidarr gave up on, under the week's stop as the first try was. */
    carryOnWeekAlbum(
        job: Parameters<typeof acquisitionService.carryOnFromLidarr>[0] & { discoveryBatchId: string },
        lidarr: Parameters<typeof acquisitionService.carryOnFromLidarr>[1]
    ) {
        return this.whileWeekRuns(job.discoveryBatchId, async (weekEnded) => {
            try {
                return await acquisitionService.carryOnFromLidarr(job, lidarr, weekEnded);
            } catch (error) {
                return weekStopped(weekEnded, error);
            }
        });
    }

    // Acquires the albums this try claimed; `weekEnded` aborts them once the week ends.
    private async acquireWeekAlbums(
        batch: DiscoveryBatch,
        jobs: Awaited<ReturnType<typeof downloadJobs.claimWeekPending>>,
        claimToken: string,
        weekEnded: AbortSignal
    ) {
        let downloadsStarted = 0;
        let downloadsFailed = 0;

        // The acquisition service's queue enforces soulseekConcurrentDownloads.
        discoveryLogger.info(
            `Processing ${jobs.length} albums (concurrency controlled by acquisition service)`,
            1
        );

        const processJob = async (job: (typeof jobs)[number], index: number) => {
            const metadata = job.metadata as any;

            discoveryLogger.info(
                `[${index + 1}/${jobs.length}] Acquiring: ${metadata.artistName} - ${metadata.albumTitle}`,
                1
            );

            try {
                const result = await this.acquireJobAlbum(batch, job, weekEnded);

                if (result.stopped) {
                    // Acquisition has already ended the job, with its reason.
                    discoveryLogger.info(`Stopped (${result.error}): ${metadata.artistName} - ${metadata.albumTitle}`, 1);
                } else if (result.success) {
                    downloadsStarted++;
                    const via = result.outcome === "carriedOn" ? "soulseek, as Lidarr gave up" : result.source;
                    discoveryLogger.success(
                        `Acquired via ${via}: ${metadata.artistName} - ${metadata.albumTitle}`,
                        1
                    );

                    // A Soulseek album arrives complete. A Lidarr album is already running, started by
                    // acquisition; its download id comes from Lidarr's grab, not from here.
                    if (result.source === "soulseek") {
                        await downloadJobs.complete([job]);
                    }
                } else {
                    downloadsFailed++;
                    discoveryLogger.error(
                        `Failed to acquire: ${metadata.albumTitle} - ${result.error}`,
                        1
                    );

                    await downloadJobs.fail([job], result.error ?? "Acquisition failed");

                    await discoveryBatchLogger.error(
                        batch.id,
                        `Failed to acquire ${metadata.albumTitle}: ${result.error}`
                    );
                }
            } catch (error: any) {
                downloadsFailed++;
                const errorMsg = error?.message || String(error);
                discoveryLogger.error(
                    `Exception acquiring ${metadata.albumTitle}: ${errorMsg}`,
                    1
                );

                await downloadJobs.fail([job], failureReason(error));

                await discoveryBatchLogger.error(
                    batch.id,
                    `Exception acquiring ${metadata.albumTitle}: ${errorMsg}`
                );
            }
        };

        const promises = jobs.map((job, index) =>
            processJob(job, index).catch(async (error: unknown) => {
                // A job whose failure could not be written is still pending: its claim is dropped and the throw
                // reaches BullMQ, whose rerun starts it. A claim left in place leaves it to the stuck-week timeout.
                await downloadJobs.dropWeekClaim(job.id, claimToken).catch((dropError) =>
                    logger.error(`[Discover] Could not drop job ${job.id}'s claim for a rerun:`, dropError));
                throw error;
            })
        );
        const settled = await Promise.allSettled(promises);
        const firstRejected = settled.find((outcome) => outcome.status === "rejected");
        if (firstRejected) throw firstRejected.reason;

        logger.info(`[Discover] Batch complete: ${downloadsStarted} succeeded, ${downloadsFailed} failed`);

        // Every job that completed or failed above told the batch. A batch with no jobs has nothing to tell it.
        if (jobs.length === 0 && (await prisma.downloadJob.count({ where: { discoveryBatchId: batch.id } })) === 0) {
            await this.checkBatchCompletion(batch.id);
        }

        discoveryLogger.section("GENERATION COMPLETE");
        discoveryLogger.table({
            "Downloads Started": downloadsStarted,
            "Downloads Failed": downloadsFailed,
            "Total Albums": batch.totalAlbums,
            "Batch ID": batch.id,
        });

        await discoveryBatchLogger.info(
            batch.id,
            weekEnded.aborted
                ? `Week ended while its downloads were starting; ${downloadsStarted} had started`
                : `${downloadsStarted} downloads started, waiting for webhooks`
        );

        discoveryLogger.end(
            true,
            weekEnded.aborted
                ? `Week ended; ${downloadsStarted}/${batch.totalAlbums} downloads had started`
                : `${downloadsStarted}/${batch.totalAlbums} downloads queued`
        );

        // The playlist is built once the downloads land and the scan finishes (checkBatchCompletion).
        return madeWeek(batch.id, downloadsStarted);
    }

    /**
     * Similar artists for every seed, fetched in small parallel batches.
     */
    private async prefetchSimilarArtists(
        userId: string,
        seeds: SeedArtist[],
        asked: SourcesAsked
    ): Promise<Map<string, any[]>> {
        const cache = new Map<string, any[]>();

        // While ListenBrainz is paused every seed is skipped until the pause lifts, and counts as unanswered.
        const fetchSimilar = async (
            seed: SeedArtist
        ): Promise<SimilarArtist[]> => {
            if (await sourcePauseController.isPaused("listenbrainz")) {
                asked.unanswered = true;
                return [];
            }
            const { artists, failed } = await findSimilarArtists(seed.mbid || "", seed.name, 20);
            if (failed) asked.unanswered = true;
            return artists;
        };

        const batchSize = 3;
        for (let i = 0; i < seeds.length; i += batchSize) {
            await stopIfCancelled(userId);
            const seedBatch = seeds.slice(i, i + batchSize);

            const results = await Promise.all(
                seedBatch.map(async (seed) => {
                    const similar = await fetchSimilar(seed);
                    return { key: seed.mbid || seed.name, similar };
                })
            );

            for (const { key, similar } of results) {
                cache.set(key, similar);
            }

            if (i + batchSize < seeds.length) {
                await new Promise((r) => setTimeout(r, 300));
            }
        }

        return cache;
    }

    /** Fails batches stuck in "downloading" or "scanning" for too long; the queue cleaner calls it. */
    async checkStuckBatches(): Promise<number> {
        const stuckBatches = await prisma.discoveryBatch.findMany({
            where: {
                status: { in: ["downloading", "scanning"] },
            },
            include: { jobs: true },
        });

        let forcedCount = 0;

        // Each batch on its own, so one that throws does not hold back the batches after it.
        for (const batch of stuckBatches) {
            try {
                if (await this.checkStuckBatch(batch)) forcedCount++;
            } catch (error) {
                logger.error(`[Discover] Could not check stuck batch ${batch.id} (${batch.status}):`, error);
            }
        }

        return forcedCount;
    }

    /** One batch's turn of `checkStuckBatches`: true when it forced the batch on (failed it, its downloads, or re-asked
     * its scan). */
    private async checkStuckBatch(batch: StuckBatch): Promise<boolean> {
        const BATCH_TIMEOUT_WITH_COMPLETIONS = 30 * 60 * 1000; // 30 minutes
        const BATCH_TIMEOUT_NO_COMPLETIONS = 60 * 60 * 1000; // 60 minutes
        const ABSOLUTE_MAX_TIMEOUT = STUCK_WEEK_LIMIT_MS; // force fail any batch older than this
        const SCANNING_RETRY_TIMEOUT = 10 * 60 * 1000; // 10 minutes - retry scan
        const SCANNING_FAIL_TIMEOUT = 30 * 60 * 1000; // 30 minutes - force fail scanning batch

        const batchAge = Date.now() - batch.createdAt.getTime();
        const completedJobs = batch.jobs.filter(
            (j) => downloadJobs.isCompleted(j.status)
        );
        const pendingJobs = batch.jobs.filter(
            (j) => downloadJobs.isActive(j.status)
        );
        // The BATCH_TIMEOUT_WITH_COMPLETIONS and BATCH_TIMEOUT_NO_COMPLETIONS check ages from the most recent sign of
        // download work (`lastWorkAt`). The ABSOLUTE_MAX_TIMEOUT check keeps ageing from the batch's creation, so
        // fresh jobs alone cannot hold a week.
        const downloadingAge = Date.now() - downloadJobs.lastWorkAt(pendingJobs);

        if (batchAge > ABSOLUTE_MAX_TIMEOUT) {
            logger.debug(
                `\n[BATCH FORCE FAIL] Batch ${batch.id} is ${Math.round(
                    batchAge / 3600000
                )}h old - force failing`
            );

            // The downloads fail first, so a throw leaves the week running for the next check. `failBatchDownloads`
            // starts checkBatchCompletion: an ending it wrote first stands. What the timeout still wins is the race
            // with that move to `scanning`, which stays in `from` (ticket 64's ruling).
            await failBatchDownloads(batch.id, "Batch force-failed due to timeout");

            return this.failBatch(batch.id, "Batch timed out after 2 hours");
        }

        if (batch.status === "scanning") {
            // Timed from the move to scanning; a batch with no `scanStartedAt` counts from creation.
            const scanAge = Date.now() - (batch.scanStartedAt ?? batch.createdAt).getTime();
            if (scanAge > SCANNING_FAIL_TIMEOUT) {
                logger.debug(
                    `\n[BATCH SCAN FAIL] Batch ${batch.id} stuck in scanning for ${Math.round(scanAge / 60000)}min - force failing`
                );

                return this.failBatch(batch.id, "Scan timed out after 30 minutes");
            } else if (scanAge > SCANNING_RETRY_TIMEOUT) {
                logger.debug(
                    `\n[BATCH SCAN RETRY] Batch ${batch.id} stuck in scanning for ${Math.round(scanAge / 60000)}min - re-queuing scan`
                );

                if (batch.errorMessage === SCAN_RETRY_MARK) {
                    return false;
                }

                // Marked before the ask, so a fault between them errs towards not asking twice. The mark lands only
                // on a batch still scanning: one another writer ended keeps its ending and is not asked.
                const marked = await updateBatchStatus(batch.id, {
                    expectedStatus: "scanning",
                    errorMessage: SCAN_RETRY_MARK,
                });
                if (!marked.success) return false;

                try {
                    await requestScan({
                        userId: batch.userId,
                        source: "discover-weekly-completion",
                        discoveryBatchId: batch.id,
                    });
                } catch (error) {
                    // A failed ask must not cost the week its one retry: the mark comes off so the next check asks.
                    const cleared = await updateBatchStatus(batch.id, { expectedStatus: "scanning", errorMessage: null });
                    if (!cleared.success) {
                        logger.error(`[Discover] Could not clear the scan retry mark on batch ${batch.id}:`, cleared.error);
                    }
                    throw error;
                }

                return true;
            }
            return false;
        }

        const hasCompletions = completedJobs.length > 0;
        const timeout = hasCompletions
            ? BATCH_TIMEOUT_WITH_COMPLETIONS
            : BATCH_TIMEOUT_NO_COMPLETIONS;

        if (downloadingAge > timeout && pendingJobs.length > 0) {
            logger.debug(
                `\n[BATCH TIMEOUT] Batch ${
                    batch.id
                } stuck for ${Math.round(downloadingAge / 60000)}min`
            );
            logger.debug(
                `   Completed: ${completedJobs.length}, Pending: ${pendingJobs.length}`
            );

            // Failing the jobs tells the batch, which moves on with what finished.
            await failBatchDownloads(batch.id, "Batch timeout - download took too long");

            logger.debug(
                `   Marked ${pendingJobs.length} pending jobs as failed`
            );

            return true;
        }
        if (pendingJobs.length === 0) {
            // Every job has settled but the batch has not moved on: its check after the last one failed.
            await downloadJobs.tellOwner("discoverBatch", batch.id);
        }
        return false;
    }

    async checkBatchCompletion(batchId: string) {
        logger.debug(`[BATCH ${batchId}] Checking completion...`);

        const batch = await prisma.discoveryBatch.findUnique({
            where: { id: batchId },
            include: { jobs: true },
        });

        if (!batch) {
            logger.debug(`[BATCH ${batchId}] Not found - skipping`);
            return;
        }

        if (
            batch.status === "completed" ||
            batch.status === "failed" ||
            batch.status === "scanning"
        ) {
            logger.debug(
                `[BATCH ${batchId}] Already ${batch.status} - skipping`
            );
            return;
        }

        // A job the user cancelled is not a failed album: it is never recorded as unavailable
        // and does not count toward "All downloads failed". A job dismissed from the tray, or the cleared
        // predecessor a retry left behind, is off the person's list and out of the counts.
        const classifyJobs = <T extends { status: string; cleared: boolean; metadata: Prisma.JsonValue }>(jobs: T[]) => {
            const live = jobs.filter((j) => !j.cleared);
            const settledAsFailed = live.filter((j) => downloadJobs.isFailed(j.status));
            const cancelled = settledAsFailed.filter(downloadJobs.isCancelled);
            const failed = settledAsFailed.filter((j) => !downloadJobs.isCancelled(j));
            return {
                completed: live.filter((j) => downloadJobs.isCompleted(j.status)).length,
                failed: failed.length,
                cancelled: cancelled.length,
                total: live.length,
                failedJobs: failed,
            };
        };
        const firstReadCounts = classifyJobs(batch.jobs);
        const pendingJobs = batch.jobs.filter(
            (j) => downloadJobs.isActive(j.status)
        );

        // Counted and sent holding the week's row lock, only while it is still downloading: every write moving it on
        // waits for that lock, so this never follows its scanning progress or its ending (ticket 86), and checks send
        // in turn, each counting no fewer finished downloads. Progress only: a fault is logged and the check goes on.
        await prisma.$transaction(async (tx) => {
            if ((await lockBatch(tx, batchId)) !== "downloading") return;
            const recounted = classifyJobs(await tx.downloadJob.findMany({ where: { discoveryBatchId: batchId } }));
            eventBus.emit({
                type: "discover:progress",
                userId: batch.userId,
                payload: { batchId, status: "downloading", completed: recounted.completed, failed: recounted.failed, total: recounted.total, progress: recounted.total > 0 ? Math.round(((recounted.completed + recounted.failed + recounted.cancelled) / recounted.total) * 100) : 100 },
            });
        }).catch((error) => logger.warn(`[BATCH ${batchId}] Downloading progress not sent:`, error));

        logger.debug(
            `[BATCH ${batchId}] Status: ${firstReadCounts.completed} completed, ${firstReadCounts.failed} failed, ${firstReadCounts.cancelled} cancelled, ${pendingJobs.length} pending (total: ${firstReadCounts.total})`
        );

        if (pendingJobs.length > 0) {
            logger.debug(
                `[BATCH ${batchId}] Still waiting for ${pendingJobs.length} downloads`
            );
            return;
        }

        // Only wait for Lidarr import if any jobs used Lidarr (have lidarrRef)
        const hasLidarrJobs = batch.jobs.some((j) => j.lidarrRef != null);
        if (hasLidarrJobs) {
            logger.debug(`[BATCH ${batchId}] All jobs done! Waiting 60s for Lidarr to finish importing...`);
            await new Promise(resolve => setTimeout(resolve, 60000));
        } else {
            logger.debug(`[BATCH ${batchId}] All jobs done via Soulseek, no Lidarr wait needed`);
        }

        // The batch and its jobs are re-read inside the move's transaction: a caller that ended the batch, or a
        // tray retry that reopened one of its jobs, during the wait decides the outcome. The counts, the
        // unavailable albums and the "all cancelled" choice come from that re-read alone. updateBatchStatus's
        // expectedStatus guard refuses a move started after another writer ended the batch.
        const lostTheBatch = Symbol("lostTheBatch");
        const activeJobReturned = Symbol("activeJobReturned");
        let refusal: string | undefined;
        const settledCounts = await prisma
            .$transaction(async (tx) => {
                // Hold the batch row's lock across the re-read and the move. A retry racing this transaction takes
                // the same lock (jobs.retryOnce), so its write is ordered wholly before the re-read or wholly after
                // the move: no undecided retry sits between reading a job and committing the move.
                await lockBatch(tx, batchId);
                const freshBatch = await tx.discoveryBatch.findUnique({
                    where: { id: batchId },
                    include: { jobs: true },
                });
                if (!freshBatch || freshBatch.status !== "downloading") {
                    // Another writer ended the batch during the wait; its ending stands.
                    logger.debug(`[BATCH ${batchId}] Status changed to ${freshBatch?.status ?? "gone"} during wait, aborting`);
                    return null;
                }

                // A job the person retried from the download tray is pending again on this batch. It stays open;
                // that job's own settle (downloadJobs.tellOwner) asks the batch again.
                if (freshBatch.jobs.some((j) => downloadJobs.isActive(j.status))) {
                    logger.debug(
                        `[BATCH ${batchId}] A job is active again (retried?) - standing down, its settle will tell the batch`
                    );
                    throw activeJobReturned;
                }

                const counts = classifyJobs(freshBatch.jobs);
                const allCancelled = counts.completed === 0 && counts.failed === 0 && counts.cancelled > 0;

                // The batch's own move goes first. A refusal rolls the transaction back and stands the check down. It
                // stays on `updateBatchStatus`, not `failBatch`: this failed write is part of the transaction whose
                // row lock also covers the unavailable-album upserts below, and `failBatch`'s write is its own
                // statement, so moving it would split that transaction in two.
                const moved = await updateBatchStatus(
                    batchId,
                    counts.completed === 0
                        ? {
                              status: "failed",
                              expectedStatus: "downloading",
                              completedAlbums: 0,
                              failedAlbums: counts.failed,
                              errorMessage: allCancelled ? "All downloads cancelled" : "All downloads failed",
                              completedAt: new Date(),
                          }
                        : {
                              status: "scanning",
                              expectedStatus: "downloading",
                              completedAlbums: counts.completed,
                              failedAlbums: counts.failed,
                              scanStartedAt: new Date(),
                          },
                    {},
                    tx
                );
                if (!moved.success) {
                    refusal = moved.error;
                    throw lostTheBatch;
                }

                for (const job of counts.failedJobs.filter((j) => j.targetMbid)) {
                    const metadata = job.metadata as any;
                    await tx.unavailableAlbum.upsert({
                        where: {
                            userId_weekStartDate_albumMbid: {
                                userId: batch.userId,
                                weekStartDate: batch.weekStart,
                                albumMbid: job.targetMbid!,
                            },
                        },
                        create: {
                            userId: batch.userId,
                            albumMbid: job.targetMbid!,
                            artistName: metadata?.artistName || "Unknown",
                            albumTitle: metadata?.albumTitle || "Unknown",
                            similarity: metadata?.similarity || 0.5,
                            tier:
                                metadata?.tier ||
                                getTierFromSimilarity(
                                    metadata?.similarity || 0.5
                                ),
                            attemptNumber: 1,
                            weekStartDate: batch.weekStart,
                        },
                        update: {
                            attemptNumber: { increment: 1 },
                        },
                    });
                }

                return {
                    completed: counts.completed,
                    failed: counts.failed,
                    cancelled: counts.cancelled,
                    total: counts.total,
                    allCancelled,
                };
            })
            .catch((error) => {
                if (error === activeJobReturned) return null;
                if (error !== lostTheBatch) throw error;
                logger.debug(`[BATCH ${batchId}] Move refused (${refusal}): standing down`);
                return null;
            });
        if (!settledCounts) return;
        const { completed, failed, total, allCancelled } = settledCounts;

        logger.debug(`[BATCH ${batchId}] Transitioning to scan phase...`);

        if (completed === 0) {
            const ending = allCancelled ? "All downloads cancelled" : "All downloads failed";
            logger.debug(`   ${ending}`);
            if (allCancelled) await discoveryBatchLogger.info(batchId, ending);
            else await discoveryBatchLogger.error(batchId, ending);

            await this.endWeek(batch.userId, batchId, "failed");
            return;
        }

        // `failBatch` can take the week in the moment after the move, and that ending has already told the owner. This
        // claim is conditional on the same row, so an ending committed before it is always seen: no claim, no scan
        // asked for and no scanning progress. It holds nothing on: an ending landing after this claim still gets its
        // scan (ticket 86).
        const claimed = await prisma.discoveryBatch.updateMany({
            where: { id: batchId, status: "scanning" },
            data: { version: { increment: 1 } },
        });
        if (claimed.count !== 1) {
            logger.debug(`[BATCH ${batchId}] The week left scanning after the move - no scan`);
            return;
        }

        logger.debug(
            `   ${completed} albums ready for playlist. Triggering scan...`
        );

        await discoveryBatchLogger.info(
            batchId,
            `${completed} completed, ${failed} failed. All successful downloads will be in playlist.`
        );

        await requestScan({
            userId: batch.userId,
            source: "discover-weekly-completion",
            discoveryBatchId: batchId,
        });

        eventBus.emit({
            type: "discover:progress",
            userId: batch.userId,
            payload: { batchId, status: "scanning", completed, failed, total, progress: 100 },
        });

        logger.debug(
            `   Scan queued - will build playlist after scan completes`
        );
    }

    async buildFinalPlaylist(batchId: string) {
        logger.debug(`Building final playlist for batch ${batchId}...`);

        const batch = await prisma.discoveryBatch.findUnique({
            where: { id: batchId },
        });

        if (!batch) {
            logger.debug(`   Batch not found`);
            return;
        }

        if (batch.status === "completed" || batch.status === "failed") {
            logger.debug(`   Batch already ${batch.status} (finalSongCount=${batch.finalSongCount}) - skipping duplicate buildFinalPlaylist`);
            return;
        }

        // A throw from the reads, the no-songs `failBatch`, the transaction or its completed write fails the week,
        // unless it left running first. A week a build's store completed (its commit reply lost) ends completed.
        let ending: "completed" | "failed" = "completed";
        let storedPlaylist: Extract<StoredPlaylist, { stored: true }> | null = null; // null: no counts to log
        try {
            const playlist = await this.pickAndStorePlaylist(batch);
            if (!playlist.stored) return;
            storedPlaylist = playlist;
        } catch (error: any) {
            logger.error(`   ERROR: Playlist build failed:`, error.message);
            logger.error(`   Stack:`, error.stack);
            // Not `failBatch`: the build ends the week itself after this catch (`endWeek`, then the queue cleanup) for
            // both outcomes, so the move would tell the owner and clear the artists twice. It shares the move's write.
            const reason = `Playlist build failed: ${error.message}`;
            if (await this.writeFailedWeek(batchId, reason)) {
                ending = "failed";
                await discoveryBatchLogger.error(batchId, reason);
            } else if ((await this.weekStatus(batchId)) !== "completed") {
                // Only a build's store writes `completed`: this one, its commit reply lost, or a second build of the
                // week, so this build tells the owner (a second build repeating it is accepted, ticket 102). Any
                // other ending was told where it ran.
                return;
            }
        }

        if (storedPlaylist) {
            const summary = `Playlist complete: ${storedPlaylist.trackCount} tracks from ${storedPlaylist.albumCount} albums`;
            logger.debug(`   ${summary}`);
            await discoveryBatchLogger.info(batchId, summary);
        }

        await this.endWeek(batch.userId, batchId, ending);
        await this.cleanupOrphanedLidarrQueue(batchId);
    }

    // Picks one song per downloaded album and stores the playlist, completing the week (no songs: `failBatch`). The
    // store takes `lockBatch` first, and every failed-week write (the cancel, the stale cleanup's `failIdleWeek`, the
    // 2 h and scan timeouts, the retry crash handler) waits on it and re-checks: one that landed first stands and
    // nothing is stored; one landing after finds the week completed (ticket 83).
    private async pickAndStorePlaylist(batch: DiscoveryBatch): Promise<StoredPlaylist> {
        const batchId = batch.id;
        const completedJobs = await prisma.downloadJob.findMany({
            where: {
                discoveryBatchId: batchId,
                status: "completed",
            },
        });

        logger.debug(`   Found ${completedJobs.length} completed downloads`);
        await discoveryBatchLogger.info(
            batchId,
            `Building playlist from ${completedJobs.length} completed downloads`
        );

        const searchCriteria = completedJobs
            .map((j) => {
                const metadata = j.metadata as any;
                return {
                    artistName: metadata?.artistName || "",
                    albumTitle: metadata?.albumTitle || "",
                    albumMbid: metadata?.albumMbid || j.targetMbid || "",
                    artistMbid: jobArtistMbid(j),
                };
            })
            .filter((c) => c.artistName && c.albumTitle);

        logger.debug(
            `   Searching for tracks using MBID (primary) + name fallback:`
        );
        for (const c of searchCriteria) {
            logger.debug(
                `     - "${c.albumTitle}" by "${c.artistName}" (MBID: ${
                    c.albumMbid || "none"
                })`
            );
        }

        // Only albums filed as Discover: a library album of the same name is the listener's own.
        let allTracks: any[] = [];
        for (const criteria of searchCriteria) {
            const tracks = await this.discoverAlbumTracks(criteria);

            if (tracks.length === 0) {
                logger.debug(
                    `     [MISS] No tracks found for "${criteria.albumTitle}" by "${criteria.artistName}"`
                );
            }

            allTracks.push(...tracks);
        }

        const uniqueTracks = Array.from(
            new Map(allTracks.map((t) => [t.id, t])).values()
        );
        allTracks = uniqueTracks;

        logger.debug(`   Found ${allTracks.length} tracks from imported albums`);

        if (allTracks.length === 0) {
            logger.debug(
                `   No tracks found after scan - albums may not have imported yet`
            );
            await this.failBatch(batchId, "No tracks found after scan");
            return { stored: false };
        }

        // One random track per album
        const tracksByAlbum = new Map<string, typeof allTracks>();
        for (const track of allTracks) {
            const albumId = track.album.id;
            if (!tracksByAlbum.has(albumId)) {
                tracksByAlbum.set(albumId, []);
            }
            tracksByAlbum.get(albumId)!.push(track);
        }

        const onePerAlbum: typeof allTracks = [];
        for (const tracks of tracksByAlbum.values()) {
            const randomTrack =
                tracks[Math.floor(Math.random() * tracks.length)];
            onePerAlbum.push(randomTrack);
        }

        // Only the albums Discover downloaded: library songs are never mixed into Discover.
        const selected = shuffleArray(onePerAlbum);

        await discoveryBatchLogger.info(
            batchId,
            `Playlist built: ${selected.length} albums`
        );

        // Not empty: an empty song list returned above.
        const target = batch.targetSongCount;
        if (selected.length < target) {
            logger.debug(
                `   NOTE: Got ${selected.length} tracks (target was ${target}, including ALL successful downloads)`
            );
            await discoveryBatchLogger.info(
                batchId,
                `Got ${selected.length} tracks (target was ${target})`
            );
        } else {
            logger.debug(
                `   SUCCESS: Got ${selected.length} tracks`
            );
        }

        // userId is fixed for the whole build, so read the config once outside the
        // interactive transaction instead of per album, keeping the transaction well
        // inside Postgres's 5 s default.
        const exclusionMonths = await exclusionMonthsOf(batch.userId);

        return prisma.$transaction(async (tx) => {
            const status = await lockBatch(tx, batchId);
            if (!status || !RUNNING_BATCH_STATUSES.includes(status)) {
                logger.debug(`   [BATCH ${batchId}] The week ended while its playlist was built - its ending stands`);
                return { stored: false };
            }
            const createdAlbums = new Map<string, string>();
            let trackCount = 0;

            for (const track of selected) {
                // Use album ID as the key for deduplication (not MBID)
                const albumKey = track.album.id;
                let discoveryAlbumId = createdAlbums.get(albumKey);

                if (!discoveryAlbumId) {
                    // By sameArtist and sameName: Lidarr's names keep accents and typographic marks the scanned
                    // names may not, and a namesake's job (another real MusicBrainz id) is not this artist's.
                    const job = completedJobs.find((j) => {
                        const metadata = j.metadata as any;
                        return (
                            sameArtist(
                                { artistMbid: jobArtistMbid(j), artistName: metadata?.artistName },
                                { artistMbid: track.album.artist.mbid, artistName: track.album.artist.name },
                            ) && sameName(metadata?.albumTitle, track.album.title)
                        );
                    });

                    const metadata = job?.metadata as any;

                    // Keep the tier chosen at selection time; recomputing it from similarity would
                    // turn wildcards back into whatever tier their score falls in.
                    const storedTier =
                        metadata?.tier ||
                        getTierFromSimilarity(metadata?.similarity || 0.5);
                    const storedSimilarity = metadata?.similarity || 0.5;

                    if (!job) {
                        logger.debug(
                            `   [WARN] No job match for: ${track.album.artist.name} - ${track.album.title}`
                        );
                        logger.debug(
                            `     Available jobs: ${completedJobs
                                .map(
                                    (j) =>
                                        `${
                                            (j.metadata as any)?.artistName
                                        } - ${
                                            (j.metadata as any)?.albumTitle
                                        }`
                                )
                                .slice(0, 5)
                                .join(", ")}...`
                        );
                    } else {
                        logger.debug(
                            `   ✓ Job matched: ${
                                track.album.artist.name
                            } - ${
                                track.album.title
                            } (tier: ${storedTier}, similarity: ${(
                                storedSimilarity * 100
                            ).toFixed(0)}%)`
                        );
                    }

                    const discoveryAlbum = await tx.discoveryAlbum.upsert({
                        where: {
                            userId_weekStartDate_rgMbid: {
                                userId: batch.userId,
                                weekStartDate: batch.weekStart,
                                rgMbid: track.album.rgMbid,
                            },
                        },
                        create: {
                            userId: batch.userId,
                            rgMbid: track.album.rgMbid,
                            ...discoveryAlbumDetails(track.album, job?.lidarrAlbumId, storedSimilarity, storedTier),
                            weekStartDate: batch.weekStart,
                            downloadedAt: new Date(),
                            status: "ACTIVE",
                        },
                        update: {
                            ...discoveryAlbumDetails(track.album, job?.lidarrAlbumId, storedSimilarity, storedTier),
                            downloadedAt: new Date(),
                        },
                    });

                    discoveryAlbumId = discoveryAlbum.id;
                    createdAlbums.set(albumKey, discoveryAlbumId);

                    await excludePick(tx, batch.userId, exclusionMonths, track.album);
                }

                await tx.discoveryTrack.create({
                    data: {
                        discoveryAlbumId,
                        trackId: track.id,
                        fileName: track.filePath.split("/").pop() || "",
                        filePath: track.filePath,
                    },
                });

                trackCount++;
            }

            const completedAt = new Date();
            const completedWrite = await updateBatchStatus(
                batchId,
                {
                    status: "completed",
                    finalSongCount: trackCount,
                    completedAt,
                    errorMessage: null,
                },
                {},
                tx
            );
            if (!completedWrite.success) throw new Error(`The completed write did not land: ${completedWrite.error}`);
            // The Discover page shows this as when the listener's week was last made.
            await tx.userDiscoverConfig.upsert({
                where: { userId: batch.userId },
                create: { userId: batch.userId, lastGeneratedAt: completedAt },
                update: { lastGeneratedAt: completedAt },
            });

            return { stored: true, albumCount: createdAlbums.size, trackCount };
        });
    }

    /**
     * Backfill the last 7 days' completed batches with albums that finished downloading after the playlist was built:
     * creates the missing DiscoveryAlbum and DiscoveryTrack rows for albums now in the library.
     */
    async reconcileDiscoveryTracks(): Promise<{
        batchesChecked: number;
        tracksAdded: number;
    }> {
        logger.debug(
            `\n[Discovery Weekly] Reconciling tracks across completed batches...`
        );

        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

        const completedBatches = await prisma.discoveryBatch.findMany({
            where: {
                status: "completed",
                completedAt: { gte: sevenDaysAgo },
            },
            orderBy: { completedAt: "desc" },
        });

        if (completedBatches.length === 0) {
            logger.debug(`   No completed batches in last 7 days to reconcile`);
            return { batchesChecked: 0, tracksAdded: 0 };
        }

        logger.debug(
            `   Found ${completedBatches.length} completed batch(es) from last 7 days`
        );

        let totalTracksAdded = 0;
        let batchesChecked = 0;

        for (const batch of completedBatches) {
            logger.debug(`   Checking batch ${batch.id}...`);
            batchesChecked++;

            const completedJobs = await prisma.downloadJob.findMany({
                where: {
                    discoveryBatchId: batch.id,
                    status: "completed",
                },
            });

            if (completedJobs.length === 0) {
                logger.debug(`     No completed jobs in batch ${batch.id}`);
                continue;
            }

            logger.debug(
                `     Found ${completedJobs.length} completed download job(s)`
            );

            const exclusionMonths = await exclusionMonthsOf(batch.userId);
            for (const job of completedJobs) {
                const metadata = job.metadata as any;
                const albumMbid = metadata?.albumMbid || job.targetMbid;
                const artistName = metadata?.artistName;
                const albumTitle = metadata?.albumTitle;

                if (!albumMbid) {
                    logger.debug(
                        `     Skipping job ${job.id} - no album MBID`
                    );
                    continue;
                }

                const existingDiscoveryAlbum =
                    await prisma.discoveryAlbum.findFirst({
                        where: {
                            userId: batch.userId,
                            weekStartDate: batch.weekStart,
                            rgMbid: albumMbid,
                        },
                    });

                if (existingDiscoveryAlbum) {
                    continue;
                }

                logger.debug(
                    `     Album "${albumTitle}" by "${artistName}" missing from Discovery - checking library...`
                );

                const tracks = await this.discoverAlbumTracks({
                    albumMbid,
                    artistName,
                    artistMbid: jobArtistMbid(job),
                    albumTitle,
                });

                if (tracks.length === 0) {
                    logger.debug(
                        `       No tracks found in library - album may not have imported yet`
                    );
                    continue;
                }

                const album = tracks[0].album;
                const similarity = metadata?.similarity || 0.5;
                const tier =
                    metadata?.tier || getTierFromSimilarity(similarity);

                logger.debug(
                    `       ✓ Creating Discovery records for ${tracks.length} track(s)...`
                );

                try {
                    await prisma.$transaction(async (tx) => {
                        // Scan completion and reconciliation can both reach the same album in one week;
                        // upsert keeps the unique constraint from rolling back the whole transaction.
                        // An existing row keeps its status and downloadedAt; the loop below adds missing tracks.
                        const discoveryAlbum = await tx.discoveryAlbum.upsert({
                            where: {
                                userId_weekStartDate_rgMbid: {
                                    userId: batch.userId,
                                    weekStartDate: batch.weekStart,
                                    rgMbid: album.rgMbid,
                                },
                            },
                            create: {
                                userId: batch.userId,
                                rgMbid: album.rgMbid,
                                ...discoveryAlbumDetails(album, job.lidarrAlbumId, similarity, tier),
                                weekStartDate: batch.weekStart,
                                downloadedAt: new Date(),
                                status: "ACTIVE",
                            },
                            update: {},
                        });
                        await excludePick(tx, batch.userId, exclusionMonths, album);

                        for (const track of tracks) {
                            const existingTrack =
                                await tx.discoveryTrack.findFirst({
                                    where: {
                                        discoveryAlbumId: discoveryAlbum.id,
                                        trackId: track.id,
                                    },
                                });

                            if (!existingTrack) {
                                await tx.discoveryTrack.create({
                                    data: {
                                        discoveryAlbumId: discoveryAlbum.id,
                                        trackId: track.id,
                                        fileName:
                                            track.filePath.split("/").pop() ||
                                            "",
                                        filePath: track.filePath,
                                    },
                                });
                                totalTracksAdded++;
                            }
                        }
                    });

                    logger.debug(
                        `       ✓ Added ${tracks.length} track(s) to Discovery Weekly`
                    );
                } catch (error: any) {
                    logger.error(
                        `       ✗ Failed to create Discovery records: ${error.message}`
                    );
                }
            }
        }

        logger.debug(
            `   Reconciliation complete: ${totalTracksAdded} tracks added across ${batchesChecked} batches`
        );

        return {
            batchesChecked,
            tracksAdded: totalTracksAdded,
        };
    }

    /** Remove this batch's Lidarr queue items that are stuck: warning, failed, or an import failed or blocked. */
    private async cleanupOrphanedLidarrQueue(batchId: string): Promise<void> {
        logger.debug(`[CLEANUP] Checking for orphaned Lidarr queue items...`);

        try {
            const batch = await prisma.discoveryBatch.findUnique({
                where: { id: batchId },
                include: { jobs: true },
            });

            if (!batch) return;

            const settings = await getSystemSettings();
            if (!isLidarrConfigured(settings)) {
                return;
            }

            const ourDownloadIds = new Set<string>();
            for (const job of batch.jobs) {
                if (job.lidarrRef) {
                    ourDownloadIds.add(job.lidarrRef);
                }
            }

            if (ourDownloadIds.size === 0) {
                logger.debug(`   No download IDs to check`);
                return;
            }

            let removed = 0;
            for (const item of await lidarrService.getQueueItems()) {
                if (!ourDownloadIds.has(item.downloadId)) continue;
                const stuck =
                    item.status === "warning" ||
                    item.status === "failed" ||
                    item.trackedDownloadState === "importFailed" ||
                    item.trackedDownloadState === "importBlocked";
                if (
                    stuck &&
                    (await removeFailedDownload(item.downloadId, "Discover batch finished", {
                        searchAgain: false,
                        item,
                    }))
                ) {
                    removed++;
                }
            }

            if (removed > 0) {
                logger.debug(`   Cleaned up ${removed} orphaned queue item(s)`);
            } else {
                logger.debug(`   No orphaned queue items found`);
            }
        } catch (error: any) {
            logger.error(
                `[CLEANUP] Error cleaning orphaned queue:`,
                error.message
            );
        }
    }

    /**
     * The one failed-week ending: writes `reason` and `completedAt` while the week is running (or in `from`), and
     * answers whether that write took the week; only then does it stop the week's running downloads with `reason`,
     * tell its owner and clear its artists. The write waits for the row lock `lockBatch` takes, so it lands whole
     * either side of `checkBatchCompletion`'s move, a tray retry (`retryOnce`) or the playlist build, never across it.
     */
    async failBatch(
        batchId: string,
        reason: string,
        { from = RUNNING_BATCH_STATUSES }: { from?: readonly string[] } = {}
    ): Promise<boolean> {
        const batch = await prisma.discoveryBatch.findUnique({
            where: { id: batchId },
            select: { userId: true },
        });
        if (!batch) return false;

        if (!(await this.writeFailedWeek(batchId, reason, from))) return false;

        await this.endFailedWeek(batch.userId, batchId, { week: reason, downloads: reason });
        return true;
    }

    /**
     * The stale cleanup's ending (ticket 108): under the row lock it re-reads the week's last work (creation, scan
     * start, an active download's `lastWorkAt`, a download's settling) and writes `reasons.week` only on a running
     * week idle for `idleForMs`, answering whether it took it; then the tail stops its downloads with
     * `reasons.downloads`. A throw from the lock, re-read or write takes nothing.
     */
    async failIdleWeek(
        batchId: string,
        idleForMs: number,
        reasons: FailedWeekReasons
    ): Promise<boolean> {
        const userId = await prisma.$transaction(async (tx) => {
            const status = await lockBatch(tx, batchId);
            if (!status || !RUNNING_BATCH_STATUSES.includes(status)) return null;
            const week = await tx.discoveryBatch.findUniqueOrThrow({
                where: { id: batchId },
                select: {
                    userId: true, createdAt: true, scanStartedAt: true,
                    jobs: { where: { status: { in: downloadJobs.ACTIVE_STATUSES } }, select: { startedAt: true, createdAt: true } },
                },
            });
            // A download that settled is work too: its completion check may be in its 60 s Lidarr wait.
            const settled = await tx.downloadJob.aggregate({
                where: { discoveryBatchId: batchId }, _max: { completedAt: true },
            });
            const lastWork = Math.max(
                week.createdAt.getTime(), week.scanStartedAt?.getTime() ?? 0, downloadJobs.lastWorkAt(week.jobs),
                settled._max.completedAt?.getTime() ?? 0
            );
            if (lastWork >= Date.now() - idleForMs) return null;
            return (await this.writeFailedWeek(batchId, reasons.week, RUNNING_BATCH_STATUSES, tx)) ? week.userId : null;
        });
        if (!userId) return false;

        await this.endFailedWeek(userId, batchId, reasons);
        return true;
    }

    // The tail of a week a failed write took: stop its running downloads with their reason, log the week's, then end
    // it, skipping the artist pass when a database fault broke the stop. Nothing in it throws.
    private async endFailedWeek(
        userId: string,
        batchId: string,
        reasons: FailedWeekReasons
    ): Promise<void> {
        const stopped = await this.stopWeekDownloads(batchId, reasons.downloads);
        await discoveryBatchLogger.error(batchId, reasons.week);
        await this.endWeek(userId, batchId, "failed", { removeArtists: stopped });
    }

    /**
     * `failBatch` for a caller that reports what it ended: answers whether the week now reads failed, by this write or
     * by an ending that landed first (most often `checkBatchCompletion`, told by the caller's own download stop). A
     * week the playlist build completed, or one gone, answers false. The re-read runs only after a false.
     */
    async failBatchLeftFailed(batchId: string, reason: string): Promise<boolean> {
        if (await this.failBatch(batchId, reason)) return true;
        return (await this.weekStatus(batchId)) === "failed";
    }

    // The week's status as it reads now; undefined for a week that is gone.
    private async weekStatus(batchId: string): Promise<string | undefined> {
        const week = await prisma.discoveryBatch.findUnique({ where: { id: batchId }, select: { status: true } });
        return week?.status;
    }

    // The failed write of a week still in `from`, answering whether it took the week; a week that left first keeps
    // its own ending. `failBatch`, `failIdleWeek` (inside its lock) and the playlist build's failure share it.
    private async writeFailedWeek(
        batchId: string,
        reason: string,
        from: readonly string[] = RUNNING_BATCH_STATUSES,
        client: Prisma.TransactionClient = prisma
    ): Promise<boolean> {
        const { count } = await client.discoveryBatch.updateMany({
            where: { id: batchId, status: { in: [...from] } },
            data: { status: "failed", errorMessage: reason, completedAt: new Date(), version: { increment: 1 } },
        });
        if (count !== 1) logger.debug(`[BATCH ${batchId}] The week left ${from.join("/")} first - its ending stands`);
        return count === 1;
    }

    // A week a failed write took stops its running downloads with `reason`, `remove: false`; one owing a stop keeps
    // that debt. This catches a tray retry committed before the write; one after reads the week ended (`retryOnce`).
    // Lidarr holding a job marks it owing, not a throw; a database fault answers false, skipping the artist pass.
    private async stopWeekDownloads(batchId: string, reason: string): Promise<boolean> {
        try {
            const running = (await downloadJobs.findActiveInWeeks([batchId])).filter((j) => !downloadJobs.stopOwedOf(j));
            if (running.length > 0) await simpleDownloadManager.stopAtLidarr(running, { reason, remove: false });
            return true;
        } catch (error: any) {
            logger.error(`[BATCH ${batchId}] The failed week's downloads could not be stopped:`, error.message);
            return false;
        }
    }

    /**
     * The end of a week whose ending write landed: tells its owner how it ended, then removes the artists nothing
     * keeps unless `removeArtists` is false. Its callers: `endFailedWeek`, `checkBatchCompletion`'s own failed ending
     * (written in its transaction) and the playlist build, which also clears the week's Lidarr queue after it.
     */
    private async endWeek(
        userId: string,
        batchId: string,
        status: "completed" | "failed",
        { removeArtists = true }: { removeArtists?: boolean } = {}
    ): Promise<void> {
        eventBus.emit({ type: "discover:complete", userId, payload: { batchId, status } });
        if (!removeArtists) return;
        // The week is ended and its owner told, so a pass that cannot take its lock is not the caller's to fix: it
        // would only turn a cancel, the stale cleanup or a stored playlist into a failure no one can do anything about.
        try {
            await this.cleanupFailedArtists(batchId);
        } catch (error: any) {
            logger.error(`[BATCH ${batchId}] The week's artist pass did not run:`, error.message);
        }
    }

    // Remove from Lidarr the Discover-tagged artists nothing keeps, sparing the ones this batch downloaded. It is the
    // queued artist job's pass (removeDiscoverArtists), so a Lidarr that cannot be read or an artist Lidarr refuses
    // goes to the admins' tray; lidarrRemoval decides each artist, and keeps one any listener's current week holds.
    private async cleanupFailedArtists(batchId: string): Promise<void> {
        const batch = await prisma.discoveryBatch.findUnique({
            where: { id: batchId },
            include: { jobs: true },
        });

        if (!batch) return;

        const successfulArtistMbids = new Set<string>();
        for (const job of batch.jobs) {
            if (downloadJobs.isCompleted(job.status)) {
                const metadata = job.metadata as any;
                if (metadata?.artistMbid) {
                    successfulArtistMbids.add(metadata.artistMbid);
                }
            }
        }

        // Another listener's generation may be picking albums; its artists are not marked in use until its batch
        // exists.
        const turn = await takeDiscoverArtistsTurn();
        const result = await removeDiscoverArtists(turn, (artist) => successfulArtistMbids.has(artist.foreignArtistId)).finally(
            () => turn.release(),
        );

        const summary = `Lidarr cleanup: ${result.removed} artists removed, ${result.kept} kept, ${result.failed.length} failed`;
        await discoveryBatchLogger.info(batchId, result.unread ? `${summary}; ${result.unread}` : summary);
    }

    /** Discovery looks for new artists, so one already in the user's library is skipped. */
    private async isArtistInLibrary(
        artistName: string,
        artistMbid: string | undefined
    ): Promise<boolean> {
        if (isMbid(artistMbid)) {
            const byMbid = await prisma.artist.findFirst({
                where: { mbid: artistMbid },
                include: { albums: { where: { location: LIBRARY_LOCATION }, take: 1 } },
            });
            if (byMbid && byMbid.albums.length > 0) {
                logger.debug(
                    `     [LIBRARY] ${artistName} IN LIBRARY (matched by MBID, ${byMbid.albums.length} album(s))`
                );
                return true;
            }
        }

        // Library albums only: an album in someone's Discover does not make the artist known.
        const byName = await prisma.artist.findFirst({
            where: artistNamed(artistName),
            include: { albums: { where: { location: LIBRARY_LOCATION }, take: 1 } },
        });

        if (byName !== null && byName.albums.length > 0) {
            logger.debug(
                `     [LIBRARY] ${artistName} IN LIBRARY (matched by name, ${byName.albums.length} album(s))`
            );
            return true;
        }

        return false;
    }

    /**
     * Owned under another id: the same artist (sameArtist: by MusicBrainz id when both have a real one, else by name
     * once folded) and agreeing titles.
     */
    private async isAlbumOwnedByName(
        artistName: string,
        albumTitle: string,
        artistMbid?: string | null
    ): Promise<boolean> {
        const wantedArtist = normalizeArtistName(artistName);
        if (!wantedArtist) return false;
        const foldedNames = (owner: string) => normalizeArtistName(owner) === wantedArtist;
        const ownedBySame = (o: { artistName: string; artistMbid: string | null }) =>
            sameArtist(o, { artistName, artistMbid }, foldedNames);

        const { albums, ownedAlbumArtists, albumTitleByRgMbid } =
            await discoverySeeding.getOwnedAlbumIndex();

        const owned =
            albums.some((a) => ownedBySame(a) && titlesAgree(a.title, albumTitle)) ||
            ownedAlbumArtists.some((o) => {
                const title = albumTitleByRgMbid.get(o.rgMbid);
                return !!title && ownedBySame(o) && titlesAgree(title, albumTitle);
            });
        if (owned) {
            logger.debug(`     [OWNED-NAME] Found "${albumTitle}" by "${artistName}"`);
        }
        return owned;
    }

    /** Whether the album was picked for this listener within their `exclusionMonths` (a row not yet expired). */
    private async isAlbumExcluded(
        albumMbid: string,
        userId: string
    ): Promise<boolean> {
        const exclusion = await prisma.discoverExclusion.findFirst({
            where: {
                userId,
                albumMbid,
                expiresAt: { gt: new Date() },
            },
        });
        return !!exclusion;
    }

    /**
     * Whether an album is a valid, not-owned, not-excluded candidate. The three
     * independent lookups run concurrently; a check that throws means "not valid".
     */
    private async isValidUnownedAlbum(
        albumMbid: string,
        userId: string,
        artistName: string,
        albumTitle: string,
        artistMbid?: string | null
    ): Promise<{ valid: boolean; reason: "owned" | "excluded" | "error" | null }> {
        const ERROR = Symbol("error");
        const [owned, ownedByName, excluded] = await Promise.all([
            discoverySeeding
                .isAlbumOwned(albumMbid, userId, artistName, albumTitle, artistMbid)
                .catch(() => ERROR),
            this.isAlbumOwnedByName(artistName, albumTitle, artistMbid).catch(() => ERROR),
            this.isAlbumExcluded(albumMbid, userId).catch(() => ERROR),
        ]);

        if (owned === ERROR || ownedByName === ERROR || excluded === ERROR) {
            return { valid: false, reason: "error" };
        }
        if (owned || ownedByName) {
            return { valid: false, reason: "owned" };
        }
        if (excluded) {
            return { valid: false, reason: "excluded" };
        }
        return { valid: true, reason: null };
    }

    private async findValidAlbumForArtist(
        artist: any,
        userId: string,
        seenAlbums: Set<string>,
        asked: SourcesAsked
    ): Promise<RecommendedAlbum | null> {
        const MIN_TRACK_COUNT = 7; // Filter out EPs
        const RECENT_YEARS = 5; // Prefer albums from last 5 years
        const currentYear = new Date().getFullYear();

        await stopIfCancelled(userId);
        try {
            // Albums from MusicBrainz release groups, browsed by MBID; no MBID, no albums.
            let topAlbums: Array<{ name: string; mbid: string }> = [];
            if (artist.mbid) {
                const rgs = await musicBrainzService.getReleaseGroups(
                    artist.mbid,
                    ["album"],
                    10
                );
                if (rgs.kind === "answered") {
                    topAlbums = rgs.value.map((rg) => ({
                        name: rg.title,
                        mbid: rg.id,
                    }));
                } else if (rgs.kind !== "absent") {
                    if (leavesUnanswered(rgs)) asked.unanswered = true;
                    logger.debug(
                        `      [SKIP] ${artist.name}: ${failureCause(rgs)}`
                    );
                }
            }

            if (topAlbums.length === 0) return null;

            const scoredAlbums: Array<{
                albumName: string;
                albumMbid: string;
                score: number;
                releaseYear: number;
                trackCount: number;
            }> = [];

            for (const album of topAlbums) {
                const mbAlbum = { id: album.mbid, title: album.name };

                if (seenAlbums.has(mbAlbum.id)) continue;

                const details = await musicBrainzService.getAlbumDetails(mbAlbum.id);
                if (details.kind !== "answered") {
                    // "Absent" is the honest no-data case; a failed
                    // lookup is logged with its cause. Both skip this
                    // album — the next one gets asked.
                    if (details.kind !== "absent") {
                        if (leavesUnanswered(details)) asked.unanswered = true;
                        logger.debug(
                            `      [SKIP] ${album.name}: ${failureCause(details)}`
                        );
                    }
                    continue;
                }

                if (details.value.primaryType !== 'Album') {
                    continue;
                }
                if (details.value.secondaryTypes?.includes('Live')) {
                    continue;
                }
                if (details.value.secondaryTypes?.includes('Compilation')) {
                    continue;
                }

                if (
                    details.value.trackCount &&
                    details.value.trackCount < MIN_TRACK_COUNT
                ) {
                    logger.debug(`      [SKIP] ${album.name} - only ${details.value.trackCount} tracks (EP)`);
                    continue;
                }

                const candidate = await this.isValidUnownedAlbum(
                    mbAlbum.id,
                    userId,
                    artist.name,
                    album.name,
                    artist.mbid
                );
                // A check that could not read the library leaves the album unanswered, like a source that did not.
                if (candidate.reason === "error") asked.unanswered = true;
                if (!candidate.valid) continue;

                let score = 0;

                // Recent albums get bonus (last 5 years)
                const releaseYear = details.value.releaseDate
                    ? parseInt(details.value.releaseDate.split('-')[0])
                    : 0;
                if (releaseYear >= currentYear - RECENT_YEARS) {
                    score += 10;
                }

                scoredAlbums.push({
                    albumName: album.name,
                    albumMbid: mbAlbum.id,
                    score,
                    releaseYear,
                    trackCount: details.value.trackCount || 0,
                });
            }

            if (scoredAlbums.length === 0) return null;

            scoredAlbums.sort((a, b) => b.score - a.score);

            const best = scoredAlbums[0];
            seenAlbums.add(best.albumMbid);

            logger.debug(`      [SELECTED] ${best.albumName} (${best.releaseYear}, ${best.trackCount} tracks, score: ${best.score.toFixed(1)})`);

            return {
                artistName: artist.name,
                artistMbid: artist.mbid,
                albumTitle: best.albumName,
                albumMbid: best.albumMbid,
                similarity: artist.avgMatch || artist.match || 0.5,
            };
        } catch (error: any) {
            lookupThrew(asked, error);
            logger.warn(
                `   Failed to get albums for ${artist.name}: ${error.message}`
            );
        }

        return null;
    }

    /**
     * False when the recent picks and this candidate are all closely similar, so playlists do not run five shoegaze
     * bands in a row.
     */
    private checkVariety(
        candidate: any,
        recentPicks: RecommendedAlbum[],
        lookbackWindow: number
    ): boolean {
        if (recentPicks.length < lookbackWindow) return true;

        const recentWindow = recentPicks.slice(-lookbackWindow);
        const avgRecentSimilarity = recentWindow.reduce((sum, p) => sum + p.similarity, 0) / recentWindow.length;

        const SIMILARITY_CLUSTER_THRESHOLD = 0.70;

        const recentAreClusteredHigh = avgRecentSimilarity >= SIMILARITY_CLUSTER_THRESHOLD;
        const candidateIsHigh = (candidate.avgMatch || candidate.match || 0) >= SIMILARITY_CLUSTER_THRESHOLD;

        if (recentAreClusteredHigh && candidateIsHigh) {
            logger.debug(`      [VARIETY] Skipping ${candidate.name} - too similar to recent picks (${(avgRecentSimilarity * 100).toFixed(0)}% avg)`);
            return false;
        }

        return true;
    }

    /**
     * Deep Cuts Strategy - Exploratory picks from seed adjacency.
     * Finds artists at 20-35% similarity - still connected but more adventurous.
     */
    private async deepCutsStrategy(
        seeds: SeedArtist[],
        targetCount: number,
        seenAlbums: Set<string>,
        userId: string,
        asked: SourcesAsked
    ): Promise<RecommendedAlbum[]> {
        logger.debug(`[STRATEGY] Deep Cuts - finding adjacent artists from seeds`);

        const recommendations: RecommendedAlbum[] = [];
        const seenArtists = new Set<string>();

        for (const seed of seeds) {
            if (recommendations.length >= targetCount) break;

            try {
                const { artists: similar, failed } = await findSimilarArtists(
                    seed.mbid || '',
                    seed.name,
                    50 // Fetch more to find low-similarity matches
                );
                if (failed) asked.unanswered = true;

                const deepCuts = similar.filter(
                    (a) => (a.match || 0) >= TIER_THRESHOLDS.deepCutMin && (a.match || 0) <= TIER_THRESHOLDS.deepCutMax
                );

                logger.debug(`   ${seed.name}: ${deepCuts.length} deep cuts found`);

                for (const artist of shuffleArray(deepCuts)) {
                    if (recommendations.length >= targetCount) break;

                    const key = artist.name.toLowerCase();
                    if (seenArtists.has(key)) continue;

                    const inLibrary = await this.isArtistInLibrary(artist.name, artist.mbid);
                    if (inLibrary) continue;

                    const pick = await this.findValidAlbumForArtist(artist, userId, seenAlbums, asked);

                    if (pick) {
                        seenArtists.add(key);
                        pick.tier = 'wildcard';
                        pick.similarity = artist.match || 0.25;
                        recommendations.push(pick);

                        logger.debug(`    ✓ [DEEP CUT] ${artist.name} - ${pick.albumTitle} (${((artist.match || 0) * 100).toFixed(0)}%)`);
                    }
                }
            } catch (error: any) {
                lookupThrew(asked, error);
                logger.error(`   Failed to get deep cuts for ${seed.name}: ${error.message}`);
            }

            if (recommendations.length < targetCount) {
                await new Promise(r => setTimeout(r, 200));
            }
        }

        logger.debug(`   Found ${recommendations.length} deep cut recommendations`);
        return recommendations;
    }

    /** Tier targets from the candidates available; a short tier's deficit moves to the tiers below it. */
    private calculateDynamicTierDistribution(
        targetCount: number,
        tierCandidates: {
            high: number;
            medium: number;
            explore: number;
        }
    ): {
        high: number;
        medium: number;
        explore: number;
        wildcard: number;
    } {
        const wildcardCount = Math.max(1, Math.ceil(targetCount * TIER_DISTRIBUTION.wildcard));
        const similarArtistTarget = targetCount - wildcardCount;

        // The similar-artist tiers' shares of what the wildcards leave.
        const similarShare = 1 - TIER_DISTRIBUTION.wildcard;
        let highTarget = Math.ceil(similarArtistTarget * (TIER_DISTRIBUTION.high / similarShare));
        let mediumTarget = Math.ceil(similarArtistTarget * (TIER_DISTRIBUTION.medium / similarShare));
        let exploreTarget = similarArtistTarget - highTarget - mediumTarget;

        const adjustments = { high: 0, medium: 0, explore: 0 };

        if (tierCandidates.high < highTarget) {
            const deficit = highTarget - tierCandidates.high;
            adjustments.high = -deficit;
            highTarget = tierCandidates.high;

            // Redistribute to medium (60%) and explore (40%)
            adjustments.medium += Math.floor(deficit * 0.6);
            adjustments.explore += Math.ceil(deficit * 0.4);
        }

        const adjustedMediumTarget = mediumTarget + adjustments.medium;
        if (tierCandidates.medium < adjustedMediumTarget) {
            const deficit = adjustedMediumTarget - tierCandidates.medium;
            adjustments.medium = tierCandidates.medium - mediumTarget;

            // Redistribute to explore
            adjustments.explore += deficit;
        }

        mediumTarget = Math.max(0, mediumTarget + adjustments.medium);
        exploreTarget = Math.max(0, exploreTarget + adjustments.explore);

        exploreTarget = Math.min(exploreTarget, tierCandidates.explore);

        logger.debug(`[DISCOVERY] Dynamic distribution: ${highTarget} high, ${mediumTarget} medium, ${exploreTarget} explore, ${wildcardCount} wildcard`);
        if (adjustments.high !== 0 || adjustments.medium !== 0 || adjustments.explore !== 0) {
            logger.debug(`   Adjustments made due to insufficient candidates`);
        }

        return {
            high: highTarget,
            medium: mediumTarget,
            explore: exploreTarget,
            wildcard: wildcardCount,
        };
    }

    /** Scores an artist by how many seeds list it: several seeds recommending it is the stronger signal. */
    private scoreArtistsByCrossSeedFrequency(
        similarCache: Map<string, any[]>
    ): Array<{
        name: string;
        mbid?: string;
        avgMatch: number;
        crossSeedCount: number;
        maxMatch: number;
    }> {
        const artistFrequency = new Map<string, {
            name: string;
            mbid?: string;
            matches: number[];
        }>();

        for (const [, similar] of similarCache.entries()) {
            for (const artist of similar) {
                const key = artist.mbid || artist.name.toLowerCase();

                if (!artistFrequency.has(key)) {
                    artistFrequency.set(key, {
                        name: artist.name,
                        mbid: artist.mbid,
                        matches: [],
                    });
                }

                artistFrequency.get(key)!.matches.push(artist.match || 0.5);
            }
        }

        const scored = Array.from(artistFrequency.values()).map(artist => ({
            name: artist.name,
            mbid: artist.mbid,
            avgMatch: artist.matches.reduce((sum, m) => sum + m, 0) / artist.matches.length,
            maxMatch: Math.max(...artist.matches),
            crossSeedCount: artist.matches.length,
        }));

        scored.sort((a, b) => {
            if (b.crossSeedCount !== a.crossSeedCount) {
                return b.crossSeedCount - a.crossSeedCount;
            }
            return b.avgMatch - a.avgMatch;
        });

        logger.debug(`[DISCOVERY] Cross-seed scored ${scored.length} unique artists`);
        if (scored.length > 0) {
            logger.debug(`   Top artist: ${scored[0].name} (${scored[0].crossSeedCount} seeds, ${(scored[0].avgMatch * 100).toFixed(0)}% avg match)`);
        }

        return scored;
    }

    /**
     * Tier-based recommendations: 30% High, 40% Medium, 20% Explore from similar
     * artists, and 10% deep-cut wildcards.
     */
    async findRecommendedAlbumsMultiStrategy(
        seeds: SeedArtist[],
        similarCache: Map<string, any[]>,
        targetCount: number,
        userId: string,
        asked: SourcesAsked
    ): Promise<RecommendedAlbum[]> {
        const seenAlbums = new Set<string>();
        const seenArtists = new Set<string>();
        const recommendations: RecommendedAlbum[] = [];

        logger.debug(`[DISCOVERY] Cross-Seed + Tier-Based Selection`);
        logger.debug(`   Target: ${targetCount} albums`);
        logger.debug(
            `   Distribution: ${Object.entries(TIER_DISTRIBUTION).map(([tier, share]) => `${share * 100}% ${tier}`).join(", ")}`
        );

        const scoredArtists = this.scoreArtistsByCrossSeedFrequency(similarCache);

        // Tier by average match across all seeds
        const byTier = {
            high: scoredArtists.filter((a) => a.avgMatch >= TIER_THRESHOLDS.high),
            medium: scoredArtists.filter(
                (a) => a.avgMatch >= TIER_THRESHOLDS.medium && a.avgMatch < TIER_THRESHOLDS.high
            ),
            explore: scoredArtists.filter(
                (a) => a.avgMatch >= TIER_THRESHOLDS.explore && a.avgMatch < TIER_THRESHOLDS.medium
            ),
        };

        logger.debug(
            `   Available: ${byTier.high.length} high, ${byTier.medium.length} medium, ${byTier.explore.length} explore`
        );

        const distribution = this.calculateDynamicTierDistribution(targetCount, {
            high: byTier.high.length,
            medium: byTier.medium.length,
            explore: byTier.explore.length,
        });

        const highCount = distribution.high;
        const mediumCount = distribution.medium;
        const exploreCount = distribution.explore;
        const wildcardCount = distribution.wildcard;
        const similarArtistTarget = targetCount - wildcardCount;

        for (const [tierName, artists] of Object.entries(byTier)) {
            if (artists.length === 0) continue;
            const sample = artists
                .slice(0, 3)
                .map((a) => `${a.name}(${(a.avgMatch * 100).toFixed(0)}%,${a.crossSeedCount}x)`)
                .join(", ");
            logger.debug(`   ${tierName.toUpperCase()} tier sample: ${sample}`);
        }

        // Shuffle each tier for variety week-to-week
        byTier.high = shuffleArray(byTier.high);
        byTier.medium = shuffleArray(byTier.medium);
        byTier.explore = shuffleArray(byTier.explore);

        const VARIETY_LOOKBACK = 2;

        const isOwnedArtist = async (artist: any): Promise<boolean> => {
            try {
                return await this.isArtistInLibrary(artist.name, artist.mbid);
            } catch {
                // A failed lookup counts as not owned, so the candidate stays in the pool.
                return false;
            }
        };

        /** The artist's album to recommend, marked with its tier (from its score unless given), or null. */
        const albumFrom = async (artist: any, label: string, tier?: RecommendedAlbum["tier"]) => {
            const pick = await this.findValidAlbumForArtist(artist, userId, seenAlbums, asked);
            if (!pick) return null;
            seenArtists.add(artist.name.toLowerCase());
            pick.similarity = artist.avgMatch || pick.similarity;
            pick.tier = tier ?? getTierFromSimilarity(pick.similarity);
            logger.debug(
                `    ✓ [${label}] ${artist.name} - ${pick.albumTitle} (${((artist.avgMatch || 0) * 100).toFixed(0)}%, ${artist.crossSeedCount}x)`
            );
            return pick;
        };

        const selectFromTier = async (
            tier: any[],
            count: number,
            tierName: "high" | "medium" | "explore"
        ): Promise<RecommendedAlbum[]> => {
            const selected: RecommendedAlbum[] = [];

            for (const artist of tier) {
                if (selected.length >= count) break;

                const key = artist.name.toLowerCase();
                if (seenArtists.has(key)) continue;

                if (!this.checkVariety(artist, [...recommendations, ...selected], VARIETY_LOOKBACK)) {
                    continue;
                }

                if (await isOwnedArtist(artist)) {
                    logger.debug(`      [SKIP] ${artist.name} - in library`);
                    continue;
                }

                const pick = await albumFrom(artist, tierName.toUpperCase(), tierName);
                if (pick) selected.push(pick);
            }

            return selected;
        };

        const fillFromRemaining = async (
            label: string,
            skipOwnedArtists: boolean
        ): Promise<void> => {
            const remaining = [
                ...byTier.high,
                ...byTier.medium,
                ...byTier.explore,
            ].filter((a) => !seenArtists.has(a.name.toLowerCase()));

            for (const artist of shuffleArray(remaining)) {
                if (recommendations.length >= similarArtistTarget) break;

                const key = artist.name.toLowerCase();
                if (seenArtists.has(key)) continue;

                if (skipOwnedArtists && (await isOwnedArtist(artist))) {
                    logger.debug(`      [SKIP] ${artist.name} - in library`);
                    continue;
                }

                const pick = await albumFrom(artist, label);
                if (pick) recommendations.push(pick);
            }
        };

        const highPicks = await selectFromTier(byTier.high, highCount, "high");
        recommendations.push(...highPicks);

        const mediumPicks = await selectFromTier(
            byTier.medium,
            mediumCount,
            "medium"
        );
        recommendations.push(...mediumPicks);

        const explorePicks = await selectFromTier(
            byTier.explore,
            exploreCount,
            "explore"
        );
        recommendations.push(...explorePicks);

        if (recommendations.length < similarArtistTarget) {
            logger.debug(
                `\n   === Filling remaining slots (NEW artists only) ===`
            );
            await fillFromRemaining("FILL", true);
        }

        if (recommendations.length < similarArtistTarget) {
            logger.debug(
                `\n   === FALLBACK: Existing artists with NEW albums ===`
            );
            logger.debug(
                `   Need ${
                    similarArtistTarget - recommendations.length
                } more recommendations`
            );
            await fillFromRemaining("EXISTING", false);
        }

        logger.debug(
            `\n   === Adding ${wildcardCount} DEEP CUT picks ===`
        );
        const wildcards = await this.deepCutsStrategy(
            seeds,
            wildcardCount,
            seenAlbums,
            userId,
            asked
        );
        for (const wc of wildcards) {
            wc.tier = "wildcard";
            recommendations.push(wc);
        }

        const tierCounts = {
            high: recommendations.filter((r) => r.tier === "high").length,
            medium: recommendations.filter((r) => r.tier === "medium").length,
            explore: recommendations.filter((r) => r.tier === "explore").length,
            wildcard: recommendations.filter((r) => r.tier === "wildcard")
                .length,
        };

        logger.debug(`[DISCOVERY] Final: ${recommendations.length} albums`);
        logger.debug(
            `   High: ${tierCounts.high}, Medium: ${tierCounts.medium}, Explore: ${tierCounts.explore}, Wildcard: ${tierCounts.wildcard}`
        );

        return recommendations.slice(0, targetCount);
    }
}

export const discoverWeeklyService = new DiscoverWeeklyService();
