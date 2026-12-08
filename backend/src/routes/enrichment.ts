import path from "path";
import { Router, Response } from "express";
import type { Prisma } from "@prisma/client";
import { logger } from "../utils/logger";
import { invalidRequest, safeError } from "../utils/errors";
import { z } from "zod";
import { prisma } from "../utils/db";
import {
  getEnrichmentProgress,
  invalidateEnrichmentProgress,
  retryFailedAndBlocked,
  redecideEverything,
  startEnrichmentNow,
} from "../workers/unifiedEnrichment";
import { wipeEnrichment, rerunEnrichment, RERUN_STEPS, type RerunStep } from "../services/enrichmentRestart";
import { enrichmentStateService } from "../services/enrichmentState";
import { enrichmentFailureService, isFailureType, type GetFailuresOptions } from "../services/enrichmentFailureService";
import {
  getSystemSettings,
  saveSystemSettings,
} from "../utils/systemSettings";
import { rateLimiter } from "../services/rateLimiter";
import { redisClient } from "../utils/redis";
import {
  DuplicateMbidError,
  moveAlbumRgMbid,
  moveArtistMbid,
} from "../services/mbidReassign";
import { forgetOwnedIndex } from "../services/discovery/ownedIndexVersion";
import { artistSortName, isMbid } from "../services/artistIdentity";
import { albumIsListed, artistIsListed, markLibraryChangedIfListed, songIsListed } from "../services/libraryChanged";
import { parseStoredCover, resolveInCoversDir } from "../services/imageStorage";
import { parseLimit, parseOffset } from "./library/paging";
import { wholeNumber } from "../utils/wholeNumber";
import { isWebAddress } from "../utils/webAddress";
import { albumShownChange, artistShownChange, songTitleChanged } from "../services/shownChanges";

const router = Router();

/** Text cannot hold a null character (the database refuses it), so one is the caller's mistake, not a server fault. */
const hasNull = (text: string) => text.includes("\u0000");

const TEXT = "text, or null to clear";
/** A text override: text, or null (or blank text) to remove the override. */
const textOverride = z
  .string(TEXT)
  .refine((text) => !hasNull(text), TEXT)
  .nullable()
  .transform((text) => (text === null || text.trim() === "" ? null : text));

const ADDRESS = "a full http or https address, or null to clear";
/** The address of an artist's picture or an album's cover: a full http or https address, a picture Kima stored itself
 * (`native:` and a path inside the covers folder), or null or blank to remove the override. Anything else is refused,
 * since a client loads it and the cover proxy fetches it. It is stored trimmed with a lower-case scheme, as Subsonic's
 * cover lookup tests for. */
const coverAddressOverride = textOverride.transform((text, ctx) => {
  if (text === null) return null;
  const address = text.trim();
  const refused = () => {
    ctx.addIssue({ code: "custom", message: ADDRESS });
    return z.NEVER;
  };
  const stored = parseStoredCover(address);
  if (stored) {
    // Every stored picture is a file with an extension, so a bare folder name is not one.
    const file = stored.relativePath === "" ? null : resolveInCoversDir(stored.relativePath);
    return file === null || path.extname(file) === "" ? refused() : address;
  }
  if (!isWebAddress(address) || !URL.canParse(address)) return refused();
  return address.replace(/^https?/i, (scheme) => scheme.toLowerCase());
});

const GENRES = "a list of text, or null to clear";
/** A genre override: a list of text, or null for the empty list a reset writes. */
const genresOverride = z
  .array(z.string(GENRES).refine((genre) => !hasNull(genre), GENRES), GENRES)
  .nullable()
  .transform((genres) => (genres === null ? [] : genres.filter((genre) => genre.trim() !== "")));

const MBID = "a MusicBrainz id";
/** A new MusicBrainz id: an id, or nothing (absent, null or blank text) when the id stays. */
const mbidInput = z
  .string(MBID)
  .nullish()
  .transform((raw, ctx) => {
    const id = raw?.trim() ?? "";
    if (id === "") return null;
    if (!isMbid(id)) {
      ctx.addIssue({ code: "custom", message: MBID });
      return z.NEVER;
    }
    return id.toLowerCase();
  });

/** A whole number from `min` to `max`, as a number or text; null or blank text removes the override. */
function clearableWholeNumber(min: number, max: number) {
  const message = `a whole number ${min}-${max}`;
  return z
    .union([z.string(message), z.number(message)], message)
    .nullable()
    .transform((raw, ctx) => {
      if (raw === null || raw === "") return null;
      const n = wholeNumber(raw);
      if (n >= min && n <= max) return n;
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    });
}

const artistEditBody = z.object({
  name: textOverride.optional(),
  bio: textOverride.optional(),
  genres: genresOverride.optional(),
  heroUrl: coverAddressOverride.optional(),
  mbid: mbidInput,
});
const albumEditBody = z.object({
  title: textOverride.optional(),
  year: clearableWholeNumber(1000, 9999).optional(),
  genres: genresOverride.optional(),
  coverUrl: coverAddressOverride.optional(),
  rgMbid: mbidInput,
});
const trackEditBody = z.object({
  title: textOverride.optional(),
  trackNo: clearableWholeNumber(1, 9999).optional(),
});

const rerunBody = z.object({ step: z.enum(RERUN_STEPS as [RerunStep, ...RerunStep[]]) });
const failuresQuery = z.object({
  entityType: z
    .string()
    .optional()
    .refine((type) => !type || isFailureType(type), "not a known failure type")
    .transform((type) => (isFailureType(type) ? type : undefined)),
  includeSkipped: z.string().optional(),
  includeResolved: z.string().optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
});
const retryBody = z.object({ ids: z.array(z.string()).min(1) });
const CONCURRENCY = "a number other than 0 required";
const concurrencyBody = z.object({ concurrency: z.number(CONCURRENCY).refine((n) => n !== 0, CONCURRENCY) });

/** Answer 404 when a Prisma update hit a row that was deleted meanwhile (P2025). */
function respondIfDeleted(res: Response, error: unknown, entity: string): boolean {
  if (typeof error !== "object" || error === null || (error as { code?: string }).code !== "P2025") {
    return false;
  }
  res.status(404).json({
    error: `${entity[0].toUpperCase()}${entity.slice(1)} not found`,
    message: `The ${entity} may have been deleted`,
  });
  return true;
}

/** Answers a failed metadata edit: an MBID taken by another row, a row deleted meanwhile, or a 500. */
function answerEditFailure(
  res: Response,
  error: unknown,
  entity: "artist" | "album" | "track",
  mbidField = "MBID",
): void {
  if (error instanceof DuplicateMbidError) {
    res.status(409).json({ error: `${mbidField} ${error.mbidValue} is already in use by another ${entity}` });
    return;
  }
  if (!respondIfDeleted(res, error, entity)) {
    safeError(res, `Update ${entity} metadata`, error);
  }
}

// What a metadata edit and a metadata reset send back, so the editor sees the same row either way.
const ARTIST_EDIT_REPLY = { albums: { select: { id: true, title: true, year: true, coverUrl: true } } } as const;
const ALBUM_EDIT_REPLY = {
  artist: { select: { id: true, name: true } },
  tracks: { select: { id: true, title: true, trackNo: true, duration: true } },
} as const;
const TRACK_EDIT_REPLY = {
  album: { select: { id: true, title: true, artist: { select: { id: true, name: true } } } },
} as const;

/**
 * The names (and picture, genres, year) a row shows, read inside the transaction `tx` with the row held until it ends,
 * so a second overlapping edit cannot pass between the read and the write. Null when the row does not exist.
 */
async function lockedArtistShown(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<Array<{
    name: string; displayName: string | null; heroUrl: string | null; userHeroUrl: string | null; genres: unknown; userGenres: unknown;
  }>>`
    SELECT "name", "displayName", "heroUrl", "userHeroUrl", "genres", "userGenres" FROM "Artist" WHERE "id" = ${id} FOR UPDATE`;
  return rows[0] ?? null;
}
/** An album's year columns and genre lists, as the shown year and genres are judged from them. */
type AlbumYearGenres = { year: number | null; originalYear: number | null; displayYear: number | null; genres: unknown; userGenres: unknown };
async function lockedAlbumShown(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<Array<{ title: string; displayTitle: string | null; coverUrl: string | null; userCoverUrl: string | null } & AlbumYearGenres>>`
    SELECT "title", "displayTitle", "coverUrl", "userCoverUrl", "year", "originalYear", "displayYear", "genres", "userGenres"
      FROM "Album" WHERE "id" = ${id} FOR UPDATE`;
  return rows[0] ?? null;
}
async function lockedTrackTitles(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<Array<{ title: string; displayTitle: string | null }>>`
    SELECT "title", "displayTitle" FROM "Track" WHERE "id" = ${id} FOR UPDATE`;
  return rows[0] ?? null;
}

/** The artist page caches its hero image; an edit or reset of the artist drops it. */
async function forgetArtistHero(artistId: string): Promise<void> {
  try {
    await redisClient.del(`hero:${artistId}`);
  } catch (err) {
    logger.warn("Failed to invalidate Redis cache:", err);
  }
}

// Authentication is per-route: a path that matches no route must 404, not 401,
// so the settings UI sees "no such control", not "log in".

/**
 * GET /enrichment/progress
 * Get comprehensive enrichment progress (artists, track tags, audio analysis)
 */
router.get("/progress", async (_req, res) => {
  try {
    const progress = await getEnrichmentProgress();
    res.json(progress);
  } catch (error) {
    logger.error("Get enrichment progress error:", error);
    res.status(500).json({ error: "Failed to get progress" });
  }
});

/**
 * GET /enrichment/status
 * Get detailed enrichment state (running, paused, etc.)
 */
router.get("/status", async (_req, res) => {
  try {
    const state = await enrichmentStateService.getState();
    const base = state || { status: "idle", currentPhase: null };
    // Surface a hang to the UI: status says running but lastActivity has not
    // moved for over 15 minutes.
    const hung =
      base.status === "running" &&
      (await enrichmentStateService.detectHang());
    res.json({ ...base, hung });
  } catch (error) {
    logger.error("Get enrichment status error:", error);
    res.status(500).json({ error: "Failed to get status" });
  }
});

/**
 * POST /enrichment/pause
 * Pause the enrichment process
 */
router.post("/pause", async (_req, res) => {
  try {
    const state = await enrichmentStateService.pause();
    res.json({
      message: "Enrichment paused",
      state,
    });
  } catch (error) {
    safeError(res, "Pause enrichment", error);
  }
});

/**
 * POST /enrichment/resume
 * Resume a paused enrichment process
 */
router.post("/resume", async (_req, res) => {
  try {
    const state = await enrichmentStateService.resume();
    res.json({
      message: "Enrichment resumed",
      state,
    });
  } catch (error) {
    safeError(res, "Resume enrichment", error);
  }
});

/**
 * POST /enrichment/stop
 * Stop the enrichment process
 */
router.post("/stop", async (_req, res) => {
  try {
    const state = await enrichmentStateService.stop();
    res.json({
      message: "Enrichment stopping...",
      state,
    });
  } catch (error) {
    safeError(res, "Stop enrichment", error);
  }
});

/** POST /enrichment/retry-failed-and-blocked
 * Re-queue every stage question still owed an answer. Nothing is reset: done
 * answers are not re-asked and terminal ones wait for a human. Admin only. */
router.post("/retry-failed-and-blocked", async (_req, res) => {
  try {
    const work = await retryFailedAndBlocked();
    invalidateEnrichmentProgress();

    res.json({
      message: "Failed and blocked work re-queued",
      description: `${work.length} stage questions handed to the queue`,
      queued: work.length,
    });
  } catch (error) {
    logger.error("Retry failed and blocked error:", error);
    res
      .status(500)
      .json({ error: "Failed to re-queue failed and blocked work" });
  }
});

/** POST /enrichment/re-decide-everything
 * Re-open every stage question so the sweep asks again. Deletes no answers. A song with a recordingMbid keeps its
 * recording answer unless a worker holds it: that one is asked again, AcoustID included. Admin only. */
router.post("/re-decide-everything", async (_req, res) => {
  try {
    const { reopened } = await redecideEverything();
    invalidateEnrichmentProgress();

    res.json({
      message: "Every stage question re-opened",
      description: `${reopened} stage records reopened`,
      reopened,
    });
  } catch (error) {
    logger.error("Re-decide everything error:", error);
    res.status(500).json({ error: "Failed to re-decide everything" });
  }
});

// The steps whose name in a reply is not their id.
const STEP_NAMES: Partial<Record<RerunStep, string>> = {
  analysis: "audio analysis",
  vectors: "sound vectors",
};

/**
 * POST /enrichment/rerun: re-runs the enrichment from one of its six steps, clearing the step's answers and everything
 * that depends on them (services/enrichmentRestart.ts). Person-decided answers and what people made stay. Admin only.
 */
router.post("/rerun", async (req, res) => {
  try {
    const body = rerunBody.safeParse(req.body);
    if (!body.success) return invalidRequest(req, res, body.error);
    const { step } = body.data;
    const wiped = await rerunEnrichment(step);
    invalidateEnrichmentProgress();
    void startEnrichmentNow();
    res.json({
      ...wiped,
      message: `Re-running from ${STEP_NAMES[step as RerunStep] ?? step}`,
    });
  } catch (error) {
    logger.error("Rerun enrichment error:", error);
    res.status(500).json({ error: "Failed to re-run enrichment" });
  }
});

/**
 * POST /enrichment/wipe-and-rerun: clears what the enrichment steps worked out and runs them again from the start
 * (services/enrichmentRestart.ts). The library, file identities and what people made stay. Admin only.
 */
router.post("/wipe-and-rerun", async (_req, res) => {
  try {
    const wiped = await wipeEnrichment();
    invalidateEnrichmentProgress();
    void startEnrichmentNow();
    res.json(wiped);
  } catch (error) {
    logger.error("Wipe and re-run enrichment error:", error);
    res.status(500).json({ error: "Failed to wipe and re-run enrichment" });
  }
});

/** POST /enrichment/sync
 * Trigger incremental enrichment (only processes pending items)
 * Fast sync that picks up new content without re-processing everything */
router.post("/sync", async (_req, res) => {
  try {
    const result = await startEnrichmentNow();

    res.json({
      message: "Incremental sync started",
      description: "Processing new and pending items only",
      result,
    });
  } catch (error) {
    safeError(res, "Trigger incremental sync", error);
  }
});

/** GET /enrichment/failures
 * Enrichment failures with filtering: track stages from TrackStage, artists and
 * podcasts from the ledger, in the EnrichmentFailure shape. */
router.get("/failures", async (req, res) => {
  try {
    const asked = failuresQuery.safeParse(req.query);
    if (!asked.success) return invalidRequest(req, res, asked.error);
    const { entityType, includeSkipped, includeResolved, limit, offset } = asked.data;

    const options: GetFailuresOptions = {};
    if (entityType) options.entityType = entityType;
    if (includeSkipped === "true") options.includeSkipped = true;
    if (includeResolved === "true") options.includeResolved = true;
    if (limit) options.limit = parseLimit(limit, 100);
    if (offset) options.offset = parseOffset(offset);

    const result = await enrichmentFailureService.getFailures(options);
    res.json(result);
  } catch (error) {
    logger.error("Get failures error:", error);
    res.status(500).json({ error: "Failed to get failures" });
  }
});

/**
 * GET /enrichment/failures/counts
 * Get failure counts by type
 */
router.get("/failures/counts", async (_req, res) => {
  try {
    const counts = await enrichmentFailureService.getFailureCounts();
    res.json(counts);
  } catch (error) {
    logger.error("Get failure counts error:", error);
    res.status(500).json({ error: "Failed to get failure counts" });
  }
});

/**
 * POST /enrichment/retry
 * Retry specific failed items
 */
router.post("/retry", async (req, res) => {
  try {
    const body = retryBody.safeParse(req.body);
    if (!body.success) return invalidRequest(req, res, body.error);
    const { ids } = body.data;

    // Reset retry count for these failures
    await enrichmentFailureService.resetRetryCount(ids);

    const failures = await Promise.all(
      ids.map((id) => enrichmentFailureService.getFailure(id)),
    );

    const present = failures.filter((f): f is NonNullable<typeof f> => f !== null);
    const exists = await enrichmentFailureService.subjectsThatExist(present);

    let queued = 0;
    let skipped = 0;
    const toResolve: string[] = [];
    const artistIdsToReset: string[] = [];
    const stageReopenIds: string[] = [];
    const podcastIdsToRefresh: string[] = [];

    for (const failure of present) {
      if (!exists(failure)) {
        // Deleted since the failure was recorded: nothing to retry.
        toResolve.push(failure.id);
        skipped++;
      } else if (failure.entityType === "artist") {
        artistIdsToReset.push(failure.entityId);
        queued++;
      } else if (failure.entityType === "podcast") {
        // The feed is refreshed on the next cycle; a refresh that works resolves the failure.
        podcastIdsToRefresh.push(failure.entityId);
        queued++;
      } else {
        // Track-stage failure (track/audio/vibe/scan): retrying reopens the
        // question on the stage record (pending, fresh attempt, error cleared)
        // and the queue re-asks it. The record is what the engine decides from,
        // so no Track columns are reset.
        stageReopenIds.push(failure.id);
        queued++;
      }
    }

    // One batch update per kind. Each is isolated so a failure resetting one
    // kind doesn't block the others.
    try {
      if (artistIdsToReset.length > 0) {
        await prisma.artist.updateMany({
          where: { id: { in: artistIdsToReset } },
          data: { enrichmentStatus: "pending", enrichmentFailures: 0 },
        });
      }
    } catch (error) {
      logger.error("Failed to reset artist enrichment for retry:", error);
    }

    try {
      if (podcastIdsToRefresh.length > 0) {
        await prisma.podcast.updateMany({
          where: { id: { in: podcastIdsToRefresh } },
          data: { lastRefreshed: new Date(0) },
        });
      }
    } catch (error) {
      logger.error("Failed to make podcasts due for refresh:", error);
    }

    try {
      if (stageReopenIds.length > 0) {
        await enrichmentFailureService.retryStageFailures(stageReopenIds);
      }
    } catch (error) {
      logger.error("Failed to reopen stage records for retry:", error);
    }

    try {
      if (toResolve.length > 0) {
        // Entities deleted since the failure was recorded - mark resolved
        await enrichmentFailureService.resolveFailures(toResolve);
      }
    } catch (error) {
      logger.error("Failed to resolve stale enrichment failures:", error);
    }

    res.json({
      message: `Queued ${queued} items for retry, ${skipped} skipped (entities no longer exist)`,
      queued,
      skipped,
    });
  } catch (error) {
    safeError(res, "Retry enrichment failures", error);
  }
});

/** PUT /enrichment/artists/:id/metadata
 * Update artist metadata manually (non-destructive overrides)
 * User edits are stored as overrides; canonical data preserved for API lookups */
router.put("/artists/:id/metadata", async (req, res) => {
    try {
      // Every field is read before anything is read from or written to the database.
      const body = artistEditBody.safeParse(req.body);
      if (!body.success) return invalidRequest(req, res, body.error);
      const { name: newName, bio, genres, heroUrl } = body.data;
      const newMbid = body.data.mbid ?? null;

      const updateData: any = {};
      let hasOverrides = false;
      if (newName !== undefined) {
        updateData.displayName = newName;
        hasOverrides = true;
      }
      if (bio !== undefined) {
        updateData.userSummary = bio;
        hasOverrides = true;
      }
      if (heroUrl !== undefined) {
        updateData.userHeroUrl = heroUrl;
        hasOverrides = true;
      }
      if (genres !== undefined) {
        updateData.userGenres = genres;
        hasOverrides = true;
      }

      if (hasOverrides) {
        updateData.hasUserOverrides = true;
      }

      // A new id and the rest of the edit are stored together or not at all. The name shown before the edit is read in
      // the same transaction, with the row held, so an edit that overlaps another is judged against the name it
      // replaced.
      const { artist, before } = await prisma.$transaction(async (tx) => {
        const before = await lockedArtistShown(tx, req.params.id);
        // sortName follows displayName. Clearing the override files the artist under its canonical name.
        const sortName = newName !== undefined ? { sortName: artistSortName(newName ?? before?.name ?? "") } : {};
        if (newMbid !== null) await moveArtistMbid(tx, req.params.id, newMbid);
        const artist = await tx.artist.update({
          where: { id: req.params.id },
          data: { ...updateData, ...sortName },
          include: ARTIST_EDIT_REPLY,
        });
        return { artist, before };
      });
      if (newMbid !== null) forgetOwnedIndex();
      await forgetArtistHero(req.params.id);

      // A shown name, picture and genre list are what a Subsonic client lists, so an edit that changes any of them
      // moves the library's change marker. An edit that sends what is already shown, a new MBID (it changes neither),
      // or an artist no client lists (Discover's, or one whose songs are missing or corrupt) moves nothing.
      const artistChange = before && artistShownChange(before, artist);
      if (artistChange) await markLibraryChangedIfListed(() => artistIsListed(req.params.id), `an artist's ${artistChange} edit`);
      res.json(artist);
    } catch (error) {
      answerEditFailure(res, error, "artist");
    }
  });

/** PUT /enrichment/albums/:id/metadata
 * Update album metadata manually (non-destructive overrides)
 * User edits are stored as overrides; canonical data preserved for API lookups */
router.put("/albums/:id/metadata", async (req, res) => {
    try {
      // Every field is read before anything is read from or written to the database.
      const body = albumEditBody.safeParse(req.body);
      if (!body.success) return invalidRequest(req, res, body.error);
      const { title: newTitle, year, genres, coverUrl } = body.data;
      const newRgMbid = body.data.rgMbid ?? null;

      const updateData: any = {};
      let hasOverrides = false;
      if (newTitle !== undefined) {
        updateData.displayTitle = newTitle;
        hasOverrides = true;
      }
      if (year !== undefined) {
        updateData.displayYear = year;
        hasOverrides = true;
      }
      if (coverUrl !== undefined) {
        updateData.userCoverUrl = coverUrl;
        hasOverrides = true;
      }
      if (genres !== undefined) {
        updateData.userGenres = genres;
        hasOverrides = true;
      }

      if (hasOverrides) {
        updateData.hasUserOverrides = true;
      }

      // A new id and the rest of the edit are stored together or not at all. The title shown before the edit is read in
      // the same transaction, with the row held, so an edit that overlaps another is judged against the title it
      // replaced.
      const { album, moved, before } = await prisma.$transaction(async (tx) => {
        const before = await lockedAlbumShown(tx, req.params.id);
        // sortName follows displayTitle, like the artist override. artistSortName is text-generic, so it serves albums
        // too. Clearing the override files the album under its canonical title.
        const sortName = newTitle !== undefined ? { sortName: artistSortName(newTitle ?? before?.title ?? "") } : {};
        const moved = newRgMbid !== null && (await moveAlbumRgMbid(tx, req.params.id, newRgMbid, { source: "editor" }));
        const album = await tx.album.update({
          where: { id: req.params.id },
          data: { ...updateData, ...sortName },
          include: ALBUM_EDIT_REPLY,
        });
        return { album, moved, before };
      });
      if (moved) forgetOwnedIndex();

      // Only a shown title, cover, year or genre list that changed is a change to what a client lists.
      const albumChange = before && albumShownChange(before, album);
      if (albumChange) await markLibraryChangedIfListed(() => albumIsListed(req.params.id), `an album's ${albumChange} edit`);
      res.json(album);
    } catch (error) {
      answerEditFailure(res, error, "album", "rgMbid");
    }
  });

/** PUT /enrichment/tracks/:id/metadata
 * Update track metadata manually (non-destructive overrides)
 * User edits are stored as overrides; canonical data preserved */
router.put("/tracks/:id/metadata", async (req, res) => {
  try {
    const body = trackEditBody.safeParse(req.body);
    if (!body.success) return invalidRequest(req, res, body.error);
    const { title, trackNo } = body.data;

    const updateData: any = {};
    let hasOverrides = false;

    // Map user edits to override fields (non-destructive)
    if (title !== undefined) {
      updateData.displayTitle = title;
      hasOverrides = true;
    }
    if (trackNo !== undefined) {
      updateData.displayTrackNo = trackNo;
      hasOverrides = true;
    }

    if (hasOverrides) {
      updateData.hasUserOverrides = true;
    }

    // The title shown before the edit is read in the same transaction, with the row held, so an edit that overlaps
    // another is judged against the title it replaced.
    const { track, before } = await prisma.$transaction(async (tx) => {
      const before = await lockedTrackTitles(tx, req.params.id);
      const track = await tx.track.update({
        where: { id: req.params.id },
        data: updateData,
        include: TRACK_EDIT_REPLY,
      });
      return { track, before };
    });

    // Only a shown title that changed is a change to what a client lists.
    if (before && songTitleChanged(before, track)) {
      await markLibraryChangedIfListed(() => songIsListed(req.params.id), "a song's title edit");
    }
    res.json(track);
  } catch (error) {
    answerEditFailure(res, error, "track");
  }
});

/**
 * POST /enrichment/artists/:id/reset
 * Reset artist metadata to canonical values (clear all user overrides)
 */
router.post("/artists/:id/reset", async (req, res) => {
  try {
    // The name shown before the reset is read in the same transaction, with the row held, so a reset that overlaps an
    // edit is judged against the name it replaced.
    const done = await prisma.$transaction(async (tx) => {
      const existingArtist = await lockedArtistShown(tx, req.params.id);
      if (!existingArtist) return null;
      const artist = await tx.artist.update({
        where: { id: req.params.id },
        data: {
          displayName: null,
          userSummary: null,
          userHeroUrl: null,
          userGenres: [],
          hasUserOverrides: false,
          // A reset clears displayName, so sortName has to file back under
          // the canonical name too -- same reason the PUT handler recomputes
          // it on clear.
          sortName: artistSortName(existingArtist.name),
        },
        include: ARTIST_EDIT_REPLY,
      });
      return { existingArtist, artist };
    });

    if (!done) {
      return res.status(404).json({
        error: "Artist not found",
        message: "The artist may have been deleted",
      });
    }
    const { existingArtist, artist } = done;
    await forgetArtistHero(req.params.id);

    // Only a shown name or picture that changed back is a change to what a client lists.
    const artistChange = artistShownChange(existingArtist, artist);
    if (artistChange) await markLibraryChangedIfListed(() => artistIsListed(req.params.id), `an artist's ${artistChange} reset`);
    res.json({
      message: "Artist metadata reset to original values",
      artist,
    });
  } catch (error) {
    if (!respondIfDeleted(res, error, "artist")) {
      safeError(res, "Reset artist metadata", error);
    }
  }
});

/**
 * POST /enrichment/albums/:id/reset
 * Reset album metadata to canonical values (clear all user overrides)
 */
router.post("/albums/:id/reset", async (req, res) => {
  try {
    // The title shown before the reset is read in the same transaction, with the row held, so a reset that overlaps an
    // edit is judged against the title it replaced.
    const done = await prisma.$transaction(async (tx) => {
      const existingAlbum = await lockedAlbumShown(tx, req.params.id);
      if (!existingAlbum) return null;
      const album = await tx.album.update({
        where: { id: req.params.id },
        data: {
          displayTitle: null,
          displayYear: null,
          userCoverUrl: null,
          userGenres: [],
          hasUserOverrides: false,
          // A reset clears displayTitle, so sortName has to file back under
          // the canonical title too -- same reason the PUT handler recomputes
          // it on clear.
          sortName: artistSortName(existingAlbum.title),
        },
        include: ALBUM_EDIT_REPLY,
      });
      return { existingAlbum, album };
    });

    if (!done) {
      return res.status(404).json({
        error: "Album not found",
        message: "The album may have been deleted",
      });
    }
    const { existingAlbum, album } = done;

    // Only a shown title, cover, year or genre list that changed back is a change to what a client lists.
    const albumChange = albumShownChange(existingAlbum, album);
    if (albumChange) await markLibraryChangedIfListed(() => albumIsListed(req.params.id), `an album's ${albumChange} reset`);
    res.json({
      message: "Album metadata reset to original values",
      album,
    });
  } catch (error) {
    if (!respondIfDeleted(res, error, "album")) {
      safeError(res, "Reset album metadata", error);
    }
  }
});

/**
 * POST /enrichment/tracks/:id/reset
 * Reset track metadata to canonical values (clear all user overrides)
 */
router.post("/tracks/:id/reset", async (req, res) => {
  try {
    // The title shown before the reset is read in the same transaction, with the row held, so a reset that overlaps an
    // edit is judged against the title it replaced.
    const done = await prisma.$transaction(async (tx) => {
      const existingTrack = await lockedTrackTitles(tx, req.params.id);
      if (!existingTrack) return null;
      const track = await tx.track.update({
        where: { id: req.params.id },
        data: {
          displayTitle: null,
          displayTrackNo: null,
          hasUserOverrides: false,
        },
        include: TRACK_EDIT_REPLY,
      });
      return { existingTrack, track };
    });

    if (!done) {
      return res.status(404).json({
        error: "Track not found",
        message: "The track may have been deleted",
      });
    }
    const { existingTrack, track } = done;

    // Only a shown title that changed back is a change to what a client lists.
    if (songTitleChanged(existingTrack, track)) await markLibraryChangedIfListed(() => songIsListed(req.params.id), "a song's title reset");
    res.json({
      message: "Track metadata reset to original values",
      track,
    });
  } catch (error) {
    if (!respondIfDeleted(res, error, "track")) {
      safeError(res, "Reset track metadata", error);
    }
  }
});

/**
 * GET /enrichment/concurrency
 * Get current enrichment concurrency configuration
 */
router.get("/concurrency", async (_req, res) => {
  try {
    const settings = await getSystemSettings();
    res.json({ concurrency: settings?.enrichmentConcurrency || 1 });
  } catch (error) {
    logger.error("Failed to get enrichment settings:", error);
    res.status(500).json({ error: "Failed to get enrichment settings" });
  }
});

/**
 * PUT /enrichment/concurrency
 * Update enrichment concurrency configuration
 */
router.put("/concurrency", async (req, res) => {
  try {
    const body = concurrencyBody.safeParse(req.body);
    if (!body.success) return invalidRequest(req, res, body.error);
    const { concurrency } = body.data;

    // Clamp concurrency to 1-5
    const clampedConcurrency = Math.max(
      1,
      Math.min(5, Math.floor(concurrency)),
    );

    await saveSystemSettings({ enrichmentConcurrency: clampedConcurrency });

    rateLimiter.updateConcurrencyMultiplier(clampedConcurrency);

    logger.debug(
      `[Enrichment Settings] Updated concurrency to ${clampedConcurrency}`,
    );

    res.json({ concurrency: clampedConcurrency });
  } catch (error) {
    logger.error("Failed to update enrichment settings:", error);
    res.status(500).json({ error: "Failed to update enrichment settings" });
  }
});

export default router;
