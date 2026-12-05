import { logger } from "../../utils/logger";
import { createPlaylistLogger } from "../../utils/playlistLogger";
import { notificationService, importFailedGroupKey } from "../notificationService";
import { prisma, Prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { eventBus } from "../eventBus";
import * as jobMoves from "../downloads/jobs";
import { simpleDownloadManager } from "../simpleDownloadManager";
import type { ImportJob } from "./types";
export const jobLoggers = new Map<string, ReturnType<typeof createPlaylistLogger>>();

/** The controller each import running in this process hands its searches: aborting it stops them starting downloads. */
const importSearches = new Map<string, AbortController>();

export function trackImportSearches(importJobId: string, controller: AbortController): void {
  importSearches.set(importJobId, controller);
}

export function untrackImportSearches(importJobId: string): void {
  importSearches.delete(importJobId);
}

// The one place an import's running searches are stopped. Every way an import ends reaches it: a write that closes the
// import (`updateImportJobFields` with a failed or cancelled status) and `stopImportDownloadsAtSource` (a cancel, a
// clean-up and a failure that removes the import all pass through). Safe to reach twice, and for an import not running
// in this process.
export function abortImportSearches(importJobId: string): void {
  importSearches.get(importJobId)?.abort();
}

export const IMPORT_JOB_KEY = (id: string) => `import:job:${id}`;
export const IMPORT_JOB_TTL = 24 * 60 * 60; // 24 hours

/** The fields an import page shows: written to the job's row on every save and sent with every progress event. */
const shownFields = (job: ImportJob) => ({
  playlistName: job.playlistName,
  status: job.status,
  progress: job.progress,
  albumsTotal: job.albumsTotal,
  albumsCompleted: job.albumsCompleted,
  tracksMatched: job.tracksMatched,
  tracksTotal: job.tracksTotal,
  tracksDownloadable: job.tracksDownloadable,
  createdPlaylistId: job.createdPlaylistId,
  error: job.error,
});

/**
 * Save import job to both database and Redis cache for cross-process sharing
 */
export async function saveImportJob(job: ImportJob): Promise<void> {
  await prisma.spotifyImportJob.upsert({
    where: { id: job.id },
    create: {
      id: job.id,
      userId: job.userId,
      spotifyPlaylistId: job.spotifyPlaylistId,
      ...shownFields(job),
      sourceUrl: job.sourceUrl,
      pendingTracks: job.pendingTracks as any,
    },
    update: {
      ...shownFields(job),
      // A job row made before its listing was known keeps the listing it later saves, not an empty one.
      pendingTracks: job.pendingTracks as any,
      updatedAt: new Date(),
    },
  });

  await cacheAndAnnounceImportJob(job);
}

// Cache a job for the worker and API processes to share, and tell the person's open import page. A cache write that
// fails drops the old copy, so `getImportJob` reads the database; Redis is optional, so neither failure is raised.
async function cacheAndAnnounceImportJob(job: ImportJob): Promise<void> {
  try {
    await redisClient.setex(IMPORT_JOB_KEY(job.id), IMPORT_JOB_TTL, JSON.stringify(job));
  } catch (error) {
    logger.warn(`Failed to cache import job ${job.id} in Redis:`, error);
    await dropCachedImportJob(job.id, "its cache write failed");
  }
  announceImportProgress(job);
}

/** Remove an import's cached copy after a committed write that could not replace it; a failure is logged. */
async function dropCachedImportJob(importJobId: string, reason: string): Promise<void> {
  try {
    await redisClient.del(IMPORT_JOB_KEY(importJobId));
  } catch (error) {
    logger.warn(`Could not clear the cached import ${importJobId} after ${reason}:`, error);
  }
}

// Change only the fields given on an import's row, then cache and announce the row as the database holds it. A write
// that closes an import uses this, not `saveImportJob`, so counts and listing that a dismissal or scan changed since
// the job was read are not written back over. A row in an excepted state, or gone, changes and announces nothing (the
// page already heard); returns false then.
export async function updateImportJobFields(
  importJobId: string,
  data: Prisma.SpotifyImportJobUncheckedUpdateManyInput,
  /** Rows in these states are left as they are. */
  exceptStatuses: string[] = [],
): Promise<boolean> {
  const { count } = await prisma.spotifyImportJob.updateMany({
    where: { id: importJobId, status: { notIn: exceptStatuses } },
    data: { ...data, updatedAt: new Date() },
  });
  if (count === 0) return false;
  if (data.status === "failed" || data.status === "cancelled") abortImportSearches(importJobId);
  try {
    await publishImportJob(importJobId);
  } catch (error) {
    // The write is committed: a missed announcement is logged, not raised, as for a dismissal's counts.
    logger.warn(`Could not announce import ${importJobId} after its write:`, error);
  }
  return true;
}

/**
 * An album finished downloading: the counts only go up. Albums finish together and a webhook may have moved the import
 * on, so a write with a lower count than the row holds leaves it. Not written to a closed import. Announced on a write.
 */
export async function recordAlbumProgress(importJobId: string, albumsCompleted: number, progress: number): Promise<boolean> {
  const written = await prisma.$executeRaw`
    UPDATE "SpotifyImportJob"
    SET "albumsCompleted" = GREATEST("albumsCompleted", ${albumsCompleted}::int),
        "progress" = GREATEST("progress", ${progress}::int),
        "updatedAt" = ${new Date()}
    WHERE "id" = ${importJobId} AND "status" NOT IN (${Prisma.join(CLOSED_IMPORT_STATES)})`;
  if (written === 0) return false;
  try {
    await publishImportJob(importJobId);
  } catch (error) {
    logger.warn(`Could not announce import ${importJobId} after its write:`, error);
  }
  return true;
}

/** The import as the database holds it, whatever a cached copy says; null when its row is gone. */
export async function getStoredImportJob(importJobId: string): Promise<ImportJob | null> {
  const row = await prisma.spotifyImportJob.findUnique({ where: { id: importJobId } });
  return row ? toImportJob(row) : null;
}

export const CLOSED_IMPORT_STATES: ImportJob["status"][] = ["completed", "failed", "cancelled"];

// Whether the import is still open in the database: its stored status, not this process's memory, so a stop from
// another process (the worker and API run apart in the split image) holds the searches here too. An import whose row is
// gone is over; then this process's searches for it are aborted as well.
export async function importStillOpen(importJobId: string): Promise<boolean> {
  const row = await prisma.spotifyImportJob.findUnique({ where: { id: importJobId }, select: { status: true } });
  const open = !!row && !CLOSED_IMPORT_STATES.includes(row.status as ImportJob["status"]);
  if (!open) abortImportSearches(importJobId);
  return open;
}

// An import is over: its searches are aborted and its unfinished downloads stopped at Lidarr (queue entry removed,
// album unwatched) unless another live job shares them. Nobody is told. Answers those Lidarr let go of (`letGo`, for
// the caller to close) and those it could not (`held`, left open for the stuck-work check to retry); a stop that
// throws holds every one with a Lidarr part.
export async function stopImportDownloadsAtSource(importJobId: string): Promise<{ letGo: { id: string }[]; held: { id: string }[] }> {
  abortImportSearches(importJobId);
  const unfinished = await prisma.downloadJob.findMany({
    where: { metadata: { path: ["spotifyImportJobId"], equals: importJobId }, status: { in: jobMoves.ACTIVE_STATUSES } },
    select: { id: true, status: true, lidarrRef: true, lidarrAlbumId: true, targetMbid: true },
  });
  if (unfinished.length === 0) return { letGo: [], held: [] };
  let heldIds: Set<string>;
  try {
    heldIds = new Set(await simpleDownloadManager.cancelJobs(unfinished));
  } catch (error) {
    logger.error(`[Spotify Import] Job ${importJobId}: could not stop its downloads in Lidarr:`, error);
    heldIds = new Set(unfinished.filter((d) => d.lidarrRef || d.lidarrAlbumId).map((d) => d.id));
  }
  const stopped = {
    letGo: unfinished.filter((d) => !heldIds.has(d.id)).map(({ id }) => ({ id })),
    held: unfinished.filter((d) => heldIds.has(d.id)).map(({ id }) => ({ id })),
  };
  if (stopped.held.length > 0) {
    logger.warn(`[Spotify Import] Job ${importJobId}: Lidarr still holds ${stopped.held.length} download(s); left open to try again`);
  }
  return stopped;
}

// Closes a failed import's unsettled downloads that Lidarr let go of (`stopImportDownloadsAtSource`), cancelled here,
// so each finds the import closed and tells nobody. Those Lidarr still holds stay open, and a fault is logged, not
// raised: the stuck-work check is the retry. True when the cancel settled at least one of them.
export async function closeImportDownloads(importJobId: string): Promise<boolean> {
  try {
    const { letGo } = await stopImportDownloadsAtSource(importJobId);
    if (letGo.length === 0) return false;
    return (await jobMoves.cancel(letGo, "Import failed")).length > 0;
  } catch (cancelError) {
    logger.error(`[Spotify Import] Job ${importJobId}: could not cancel its downloads:`, cancelError);
    return false;
  }
}

// Fails an import from outside it (the stuck-work check, the stale-job cleanup); a final state keeps its outcome. The
// tray notice is built from a read before the write, so a written failure is always told. Its downloads are closed
// after the failure (`closeImportDownloads`). False when closed or gone.
export async function failImportJob(importJobId: string, error: string): Promise<boolean> {
  const row = await prisma.spotifyImportJob.findUnique({
    where: { id: importJobId },
    select: { userId: true, playlistName: true },
  });
  if (!row) return false;
  if (!(await updateImportJobFields(importJobId, { status: "failed", error }, CLOSED_IMPORT_STATES))) return false;

  jobLoggers.delete(importJobId);
  notifyImportFailed({ id: importJobId, userId: row.userId, playlistName: row.playlistName, error });

  await closeImportDownloads(importJobId);
  return true;
}

// Marks an import as building its playlist: its status and progress, and its listing only when the row has none yet.
// The link to a playlist, the counts and a listing a dismissal changed are the row's own and are left alone, and the
// build reads the row's listing (a song dismissed while the build waited stays dismissed). A job with no row yet gets
// one. False when the row is already linked or closed.
export async function markBuilding(job: ImportJob): Promise<boolean> {
  const row = await prisma.spotifyImportJob.findUnique({ where: { id: job.id } });
  if (!row) {
    await saveImportJob({ ...job, status: "creating_playlist", progress: 90 });
  } else {
    if (row.createdPlaylistId || CLOSED_IMPORT_STATES.includes(row.status as ImportJob["status"])) return false;
    const listingEmpty = !Array.isArray(row.pendingTracks) || row.pendingTracks.length === 0;
    await updateImportJobFields(
      job.id,
      { status: "creating_playlist", progress: 90, ...(listingEmpty ? { pendingTracks: job.pendingTracks as any } : {}) },
      CLOSED_IMPORT_STATES,
    );
    if (!listingEmpty) job.pendingTracks = toImportJob(row).pendingTracks;
  }
  job.status = "creating_playlist";
  job.progress = 90;
  job.updatedAt = new Date();
  return true;
}

// Cache an import's row as the database holds it and tell the person's open import page. A read that fails drops the
// cached copy before its error is raised, so no reader is served the state from before the write; the page's poll
// makes up the missed event.
export async function publishImportJob(importJobId: string): Promise<void> {
  let row;
  try {
    row = await prisma.spotifyImportJob.findUnique({ where: { id: importJobId } });
  } catch (error) {
    await dropCachedImportJob(importJobId, "its read failed");
    throw error;
  }
  if (row) await cacheAndAnnounceImportJob(toImportJob(row));
}

export function announceImportProgress(job: ImportJob): void {
  eventBus.emit({
    type: "import:progress",
    userId: job.userId,
    payload: { jobId: job.id, ...shownFields(job) },
  });
}

// Tell the person's open import page the counts of the import that made `playlistId`, as the database holds them now. A
// write to a playlist's waiting entries (a dismissal, a scan placing songs) changes those counts without saving the
// job, so it calls this after it commits. A playlist no import made has nothing to announce.
export async function announceImportCounts(playlistId: string): Promise<void> {
  try {
    const row = await prisma.spotifyImportJob.findFirst({
      where: { createdPlaylistId: playlistId },
      orderBy: { createdAt: "desc" },
    });
    if (row) announceImportProgress(toImportJob(row));
  } catch (error) {
    // The write it follows is committed: a missed announcement is logged, not raised.
    logger.warn(`Could not announce import counts for playlist ${playlistId}:`, error);
  }
}
export function toImportJob(
  dbJob: Prisma.SpotifyImportJobGetPayload<object>,
): ImportJob {
  return {
    id: dbJob.id,
    userId: dbJob.userId,
    spotifyPlaylistId: dbJob.spotifyPlaylistId,
    playlistName: dbJob.playlistName,
    status: dbJob.status as ImportJob["status"],
    progress: dbJob.progress,
    albumsTotal: dbJob.albumsTotal,
    albumsCompleted: dbJob.albumsCompleted,
    tracksMatched: dbJob.tracksMatched,
    tracksTotal: dbJob.tracksTotal,
    tracksDownloadable: dbJob.tracksDownloadable,
    createdPlaylistId: dbJob.createdPlaylistId,
    error: dbJob.error,
    sourceUrl: dbJob.sourceUrl,
    createdAt: dbJob.createdAt,
    updatedAt: dbJob.updatedAt,
    pendingTracks: (dbJob.pendingTracks as any) || [],
  };
}

/**
 * Get import job from Redis cache or database
 * Redis provides cross-process sharing between API and worker processes
 */
export async function getImportJob(importJobId: string): Promise<ImportJob | null> {
  try {
    const cached = await redisClient.get(IMPORT_JOB_KEY(importJobId));
    if (cached) {
      const job: ImportJob = JSON.parse(cached);
      // A job that made its playlist has its counts changed by the playlist's own writes (a dismissal, a scan placing
      // a song), which go to the database alone: the database is its truth, the cache only serves a job still running.
      if (!job.createdPlaylistId) return job;
    }
  } catch (error) {
    logger.warn(
      `Failed to read import job ${importJobId} from Redis:`,
      error,
    );
  }

  const dbJob = await prisma.spotifyImportJob.findUnique({
    where: { id: importJobId },
  });

  if (!dbJob) return null;

  const job = toImportJob(dbJob);

  try {
    await redisClient.setex(
      IMPORT_JOB_KEY(importJobId),
      IMPORT_JOB_TTL,
      JSON.stringify(job),
    );
  } catch (error) {
    logger.warn(
      `Failed to cache import job ${importJobId} in Redis:`,
      error,
    );
    // Continue - Redis is optional
  }

  return job;
}

export function notifyImportFailed(job: Pick<ImportJob, "id" | "userId" | "playlistName" | "error">): void {
  sendImportFailedNotice(job).catch((e) => logger.error(`[Spotify Import] Job ${job.id}: failure notification failed:`, e));
}

// The tray notice for an import that failed. Resolves once it is stored, so a caller can count it.
function sendImportFailedNotice(job: Pick<ImportJob, "id" | "userId" | "playlistName" | "error">) {
  return notificationService.notifyImportFailed(job.userId, job.id, job.playlistName, job.error ?? "Unknown error");
}

// Every failure write (`failImportJob`, `markJobFailed`, the import's own catch) sends its notice just after the write,
// so a failed import with no notice under its key lost it to a stop in between. Only failures 5 minutes to a day old
// are told: younger ones may still be sending, and older notices may have aged out. Run by `recoverStuckWork`.
export async function announceLostImportFailures(): Promise<number> {
  const now = Date.now();
  const failed = await prisma.spotifyImportJob.findMany({
    where: { status: "failed", updatedAt: { gte: new Date(now - 24 * 60 * 60_000), lte: new Date(now - 5 * 60_000) } },
    select: { id: true, userId: true, playlistName: true, error: true },
    orderBy: { updatedAt: "asc" },
  });
  if (failed.length === 0) return 0;
  const notices = await prisma.notification.findMany({
    where: { groupKey: { in: failed.map((job) => importFailedGroupKey(job.id)) } },
    select: { userId: true, groupKey: true },
  });
  const told = new Set(notices.map((n) => `${n.userId} ${n.groupKey}`));
  let sent = 0;
  for (const job of failed) {
    if (told.has(`${job.userId} ${importFailedGroupKey(job.id)}`)) continue;
    try {
      await sendImportFailedNotice(job);
      sent++;
    } catch (error) {
      logger.error(`[Spotify Import] Job ${job.id}: could not send its lost failure notice:`, error);
    }
  }
  return sent;
}

/** An import past its downloads: finished, given up, or scanning and building its playlist. */
export const HANDED_OFF_STATES: ImportJob["status"][] = ["completed", "failed", "cancelled", "scanning", "creating_playlist"];

/**
 * The states the downloads check does not act in: an import not yet downloading (queued or fetching), and one already
 * past its downloads.
 */
export const NOT_WAITING_FOR_DOWNLOADS: ImportJob["status"][] = ["pending", "fetching", ...HANDED_OFF_STATES];

// Records what the downloads check found: only its own fields, and only on an import still waiting for its downloads.
// The check read the import some time ago, so a person's cancel (the row is gone) or a path that closed or handed it on
// meanwhile is not written over. False when nothing was written.
export async function recordDownloadsCheck(job: ImportJob, fields: { status?: ImportJob["status"]; error?: string }): Promise<boolean> {
  const written = await updateImportJobFields(job.id, { progress: job.progress, ...fields }, NOT_WAITING_FOR_DOWNLOADS);
  // The first move to scanning is stamped, so a scan that never finishes is timed from there: not from its last
  // re-queue, and not from a retry after a scan request that failed and was rolled back. A stop between the two writes
  // leaves no stamp, and the queue cleaner then times the scan from the row's last write.
  if (written && fields.status === "scanning") {
    await prisma.spotifyImportJob.updateMany({ where: { id: job.id, scanStartedAt: null }, data: { scanStartedAt: new Date() } });
  }
  return written;
}
/** Every state but scanning: the write that undoes the move to scanning leaves an import that has moved on since. */
export const NOT_SCANNING: ImportJob["status"][] = ["pending", "fetching", "downloading", "creating_playlist", "completed", "failed", "cancelled"];

/** A new import job's id. */
export const newImportJobId = () => `import_${Date.now()}_${Math.random().toString(36).substring(7)}`;
