/**
 * A download job's status, through twelve moves: create, start, start in process, grab, ungrab, hold, resume, fall
 * back, complete, fail, cancel, park.
 * No other code writes a job's status.
 *
 * Each move runs in one statement (`ungrab`: one per job; `grab`: after a row-locked read) and only from a state it
 * can leave, so a job two paths reach is settled once and told once: start and complete leave pending or processing,
 * fail and cancel the same. Each merges its metadata into what the row holds (a null value clears a field), so a
 * webhook that wrote in between keeps what it wrote. The moves that end a job tell the user through the notification
 * policy, and the Discover batch and the Spotify import the job belongs to. Park keeps a job running while Lidarr
 * holds its download for a person, and tells the user once.
 * Start keeps a job's attempt count, setting it to 1 only for a job that has none. Create opens a job (pending, or
 * processing for a download already under way), in the caller's transaction when it has one. Grab gives the jobs
 * waiting for an album the Lidarr download that took it (`ungrab` takes a grab back for a download Kima removed
 * meanwhile, and answers how many jobs it restored), hold puts a job back to pending while Lidarr is away (keeping
 * the album Lidarr was set watching, so a stop lets it go), and resume claims a held job for its next start. Fall
 * back takes a job Lidarr gave up on away from Lidarr, once and for good (start, grab and hold pass it by), for
 * Soulseek to carry on in this process. Complete in a caller's
 * transaction is `settleCompleted` (which, when asked, leaves a job Lidarr or Soulseek took since the caller read it:
 * `unlessCarried`), then `announceCompleted` once it commits, all inside `completing`. Writes that
 * leave the status alone still belong here, because they change what the job holds: `countFailedRelease` and
 * `releaseDownload` (a job's download and the releases it has used), `noteArtist`, the stop a job owes at Lidarr
 * (`markStopOwed`, `clearStopOwedOfRemoved`, `revokeStopOwed`, `clearStopOwedUnlessRemove`; `findOwingRemove` reads
 * it), and `mergeMetadata` for a writer with nothing of its own. A Discover week's start claims its pending jobs,
 * each for one try (`claimWeekPending`, `dropWeekClaim`). `cancelUnlessRemoveOwed` is the cancel a stop at Lidarr
 * ends with: a job owing a person's remove is left for the caller to remove.
 *
 * A move answers once the rows and the user's notice are written, and returns the jobs it settled with their metadata
 * as it now is. The Discover batch's and the import's completion checks run after it, detached (a batch check can wait
 * 60 s for Lidarr), one at a time per batch and per import, with a failure logged. This module imports neither: each
 * owner registers its check through `onOwnerSettled` at start (`owners.ts`). `whenIdle` waits for them, and for any
 * move that tells (park, complete, fail, cancel) still writing or telling, for tests and shutdown.
 * `withoutFailureMarks` is the metadata of a job with what a failure left on it, its resume mark and its week claim
 * removed, for a retry's replacement or a re-queue.
 * `failAndStop` is `fail` for downloads whose stop Lidarr is asked next (a timeout, a Lidarr give-up), each owing the
 * stop unless it owes one.
 * `onStopped` and `onCompleted` tell work running in this process (a Soulseek download) which jobs a cancel, a stall,
 * a `failAndStop` or a completion settled.
 *
 * Around the moves: `findActive` is the one dedupe lookup, asking what the active-job unique indexes enforce (person,
 * kind, album, song or peer-file key and Discover batch, a dismissed job included; albums, pending-song retries and
 * manual Soulseek files have one each);
 * `createOnce` opens a job unless that lookup finds one running; `retryOnce` clears a failed job and makes its
 * replacement in one transaction, or answers the job already running, or that another retry was here first; `dismiss`
 * and `dismissAllSettled` take settled jobs off the list and leave running ones; `remove` cancels running ones and
 * deletes the rows once the checks that read them have, and `removeUnlessOwingStop` does so except where a row owes a
 * stop at Lidarr, read in each write's own statement; `whileRemoveOwed` takes a row off only while it still owes a
 * person's remove.
 * `failNeverStarted` fails the pending jobs whose wait outlasted a timeout, `failInterrupted` runs once at start and
 * fails the active jobs whose work ran in the process that stopped, and `failLeftBehind` fails those still left, begun
 * before this process started (`PROCESS_STARTED_AT`), should that sweep have failed; `failStalled` fails those still
 * processing after `STALLED_AFTER_MS`. Each sweep's write holds the
 * rule it selected by, so a job that moved on since it was read is left. `findStale` is the admin cleanup's wider
 * stale rule on the same clock. Retention deletes go through `deleteSettledBefore` (jobs) and `deleteIdleWeeksBefore`
 * (Discover weeks), both sparing what still holds an album at Lidarr. `stillActive` reads whether one job is running,
 * and `stillActiveOrTrue` counts one it cannot read as running; `findHeld` and `isHeldForLidarr` are the one test of a
 * job held for Lidarr.
 *
 * Whether a job is tried again is answered here, apart from the replacement of a retried pending song, which the retry
 * route makes through `retryOnce` because its pending-track rows live outside this module. A person's retry of a failed
 * job: `findRetryable` finds it, `planRetry` says what the retry is (or why it cannot be), and `retryAlbum` makes the
 * replacement through `retryOnce`. A manual download's is made by `retryManualDownload` in `manualSoulseek.ts`,
 * from the peer file it kept (`manualFileOf`). A job that ends interrupted or stalled is told to try again, or, for
 * a manual download that kept no peer file, to search again. A release Lidarr gave up on: `countFailedRelease` uses
 * one attempt, and says when the person's limit is reached and the job must fail. A request to download an album that
 * has just failed waits: `recentlyFailed`. The status groups and their predicates (`isActive`, `isFailed`, `isSettled`,
 * `isCompleted`) are the one way to ask of a job's status; a group's `includes` is not.
 *
 * Lidarr and slskd are not talked to here: that stays with the download manager.
 */

import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { whenDrained, yieldToEventLoop } from "../../utils/async";
import { eventBus } from "../eventBus";
import { lockBatch, RUNNING_BATCH_STATUSES } from "../discovery/optimisticBatchUpdate";
import { notificationService } from "../notificationService";
import { notificationPolicyService } from "../notificationPolicyService";
import { ACTIVE_STATUSES, FAILED_STATUSES, SETTLED_STATUSES, isActive } from "./jobStatuses";
import type { SourceLabel } from "./failureReason";
import { metadataOf, textOf } from "./jobMetadata";

/** Where a job's download comes from. */
export type DownloadSource = "soulseek" | "lidarr";

export const SOURCE_LABEL: Record<DownloadSource, SourceLabel> = { soulseek: "Soulseek", lidarr: "Lidarr" };

/** What a caller holds of a job it wants to move: only the id is read. */
export type JobRef = { id: string };
type JobRow = JobRef & { type: string; metadata: Prisma.JsonValue };

/** A job a move settled (or parked), as the move left it. */
export type SettledJob = {
    id: string;
    userId: string;
    type: string;
    subject: string;
    discoveryBatchId: string | null;
    status: string;
    error: string | null;
    /** The album's release-group and the artist's MusicBrainz ids the job names; a completed job's tray row
     * links to the local rows holding them. */
    targetMbid: string | null;
    artistMbid: string | null;
    metadata: Prisma.JsonValue;
};

export type StartInput = {
    correlationId: string;
    lidarrAlbumId: number | null;
    /** The download the job takes over, when it joins one already running. */
    lidarrRef?: string | null;
    artistMbid?: string | null;
    metadata?: Record<string, unknown>;
};

export {
    JOB_STATUSES, ACTIVE_STATUSES, FAILED_STATUSES, SETTLED_STATUSES,
    isActive, isFailed, isSettled, isCompleted, isJobStatus,
} from "./jobStatuses";

/**
 * The kind of a person's manual download of one peer's file. It waits its turn in this process's queue as pending, with
 * no time limit until its download starts; a restart fails it (`failInterrupted`, else `failLeftBehind`).
 */
export const MANUAL_SOULSEEK_TYPE = "soulseek-search";

/** What a manual download keeps in its metadata (`manualFile`) to run again: the peer's file and where it lands. */
export type ManualFile = {
    username: string;
    fullPath: string;
    filename: string;
    size: number;
    /** The folders it lands in, inside the music folder: artist, then album. */
    artist: string;
    album: string;
};

/** The manual download a job holds, or null for a job made before it was kept (or a job of another kind). */
export function manualFileOf(job: { type: string; metadata: Prisma.JsonValue }): ManualFile | null {
    if (job.type !== MANUAL_SOULSEEK_TYPE) return null;
    const file = metadataOf(job).manualFile;
    if (!file || typeof file !== "object" || Array.isArray(file)) return null;
    const { username, fullPath, filename, size, artist, album } = file;
    const texts = [username, fullPath, filename, artist, album];
    if (!texts.every((t) => typeof t === "string" && t) || typeof size !== "number") return null;
    return { username, fullPath, filename, size, artist, album } as ManualFile;
}

/** Why a manual download made before its file was kept cannot be retried, and what to do instead. */
const SEARCH_AGAIN = "search Soulseek for the file again";

/** Whether a settled job ended because the user stopped it, not because the download failed. */
export function isCancelled(job: { metadata: Prisma.JsonValue }): boolean {
    return metadataOf(job).cancelled === true;
}

/** The newest sign of download work among active jobs, in ms: a job's start, or its join to the week while still
 * pending (a tray or manager retry). 0 for none. Both Discover week clocks, the sweep's and the stale cleanup's. */
export function lastWorkAt(activeJobs: { startedAt: Date | null; createdAt: Date }[]): number {
    return activeJobs.reduce((latest, j) => Math.max(latest, (j.startedAt ?? j.createdAt).getTime()), 0);
}

/** Why a stop is owed at Lidarr: the reason it was asked for, and whether the job comes off the list (`remove`). */
export type StopOwed = { reason: string; remove: boolean };

/** The stop a job owes Lidarr because it could not let go: why the stop was asked for, and whether the job
 * comes off the list when it lands (`remove`) or is cancelled instead. Null when the job owes nothing. */
export function stopOwedOf(job: { metadata?: Prisma.JsonValue }): StopOwed | null {
    const owed = metadataOf(job).stopOwed as { reason?: unknown; remove?: unknown } | undefined;
    if (!owed || typeof owed.reason !== "string") return null;
    return { reason: owed.reason, remove: owed.remove === true };
}

/** SQL test for the mark `stopOwedOf` reads; the two agree: a stop is owed once its reason (a string) is there. */
const OWES_STOP = Prisma.sql`coalesce(jsonb_typeof(metadata -> 'stopOwed' -> 'reason') = 'string', false)`;

/** SQL test for a stop owed whose `remove` is `stopOwedOf`'s: the mark is there and its flag is the boolean true. */
const OWES_REMOVE = Prisma.sql`(${OWES_STOP} AND coalesce(metadata -> 'stopOwed' -> 'remove' = 'true'::jsonb, false))`;

/** SQL test for a job Lidarr gave up on (`fallBack`; `lidarrGaveUpOn` in TS): its mark is an object. Its `start`,
 *  `grab` and `hold` pass it by. */
const LIDARR_GAVE_UP = Prisma.sql`coalesce(jsonb_typeof(metadata -> 'lidarrGaveUp') = 'object', false)`;

/** SQL test for a job still on Lidarr's side: active and not given up on (`fallBack`). */
const STILL_WITH_LIDARR = Prisma.sql`(status = ANY(${ACTIVE_STATUSES}::text[]) AND NOT ${LIDARR_GAVE_UP})`;

/** SQL test for a job Soulseek carries (`isCarriedBySoulseek` in TS): its source is the text "soulseek". */
const CARRIED_BY_SOULSEEK = Prisma.sql`coalesce(metadata->>'currentSource', '') = 'soulseek'`;

/** SQL test for a job that still holds its album at Lidarr, whatever its week: it is active or owes a stop. */
const HOLDS_ALBUM = Prisma.sql`(status = ANY(${ACTIVE_STATUSES}::text[]) OR ${OWES_STOP})`;

export type CreateInput = {
    userId: string;
    subject: string;
    type: string;
    targetMbid?: string | null;
    artistMbid?: string | null;
    discoveryBatchId?: string | null;
    /** Pending waits to be started. Processing is for a download already under way: attempt 1, started now. */
    status?: "pending" | "processing";
    metadata?: Prisma.InputJsonObject;
};

/** Opens a job. Pass the transaction's client to open it inside one. */
export function create(input: CreateInput, db: Pick<Prisma.TransactionClient, "downloadJob"> = prisma) {
    const { status = "pending", ...fields } = input;
    return db.downloadJob.create({
        data: { ...fields, status, ...(status === "processing" ? { attempts: 1, startedAt: new Date() } : {}) },
    });
}

/**
 * What the active-album index calls one album: the same person, kind of job, album and Discover batch (none for a
 * library job).
 */
export type ActiveKey = {
    userId: string;
    type: string;
    targetMbid: string;
    discoveryBatchId?: string | null;
};

type JobDb = Pick<Prisma.TransactionClient, "downloadJob">;

// The pending or running job an active-job unique index (album or track) would collide with, or null. It asks the
// index's own question: a dismissed job still counts (the index ignores `cleared`), and a library job, a Discover
// batch's job and a track job of one album id are different jobs.
export function findActive(key: ActiveKey, db: JobDb = prisma) {
    return db.downloadJob.findFirst({
        where: {
            userId: key.userId,
            type: key.type,
            targetMbid: key.targetMbid,
            discoveryBatchId: key.discoveryBatchId ?? null,
            status: { in: ACTIVE_STATUSES },
        },
        orderBy: { createdAt: "asc" },
    });
}

/** What `createOnce` did: opened the job, or found the one already running for its album, song or peer file. */
export type CreateOnceOutcome =
    | { created: Awaited<ReturnType<typeof create>> }
    | { running: NonNullable<Awaited<ReturnType<typeof findActive>>> };

// Opens a job for an album, song or peer file unless one is already pending or running for it (what `findActive`
// asks), and answers that one instead. Two calls at once make one job: the loser's insert meets the active-job unique
// index and it answers the winner. Needs a `targetMbid`.
export async function createOnce(input: CreateInput & { targetMbid: string }): Promise<CreateOnceOutcome> {
    const key = { userId: input.userId, type: input.type, targetMbid: input.targetMbid, discoveryBatchId: input.discoveryBatchId };
    const running = await findActive(key);
    if (running) return { running };
    try {
        return { created: await create(input) };
    } catch (error: any) {
        if (error?.code !== "P2002") throw error;
        const winner = await findActive(key);
        // A conflict on another unique key, or a winner that has ended already: not this module's to answer.
        if (!winner) throw error;
        return { running: winner };
    }
}

/** Whether a dismiss took the job off the list, found it still running, or found no such job of the person's. */
export type DismissResult = "dismissed" | "running" | "missing";

/**
 * Takes a settled job (completed or failed) off the person's list. A job still pending or processing stays, so
 * dismissing cannot hide a download while it works. Not a status move: `cleared` is only a list flag.
 */
export async function dismiss(userId: string, id: string): Promise<DismissResult> {
    const settled = { where: { id, userId, status: { in: SETTLED_STATUSES } }, data: { cleared: true } };
    if ((await prisma.downloadJob.updateMany(settled)).count > 0) return "dismissed";
    const stays = await prisma.downloadJob.findFirst({ where: { id, userId }, select: { status: true } });
    if (!stays) return "missing";
    if (isActive(stays.status)) return "running";
    // It settled between the two reads.
    await prisma.downloadJob.updateMany(settled);
    return "dismissed";
}

/** Takes every settled job off the person's list and leaves the running ones. Returns how many it took. */
export async function dismissAllSettled(userId: string): Promise<number> {
    const { count } = await prisma.downloadJob.updateMany({
        where: { userId, status: { in: SETTLED_STATUSES }, cleared: false },
        data: { cleared: true },
    });
    return count;
}

/**
 * What a retry made: the job already downloading the album, `alreadyRetried` when another retry cleared the failed job
 * first and nothing is running now (nothing to start or report), the replacement, or `refused` (`WEEK_ENDED`) when
 * the job's Discover week had ended by the claim, with nothing cleared or made.
 */
export type RetryOutcome<T> =
    | { running: NonNullable<Awaited<ReturnType<typeof findActive>>> }
    | { alreadyRetried: true }
    | { replacement: T }
    | { refused: string };

// Retries a failed download once: in one transaction the failed job leaves the list (the first to clear it wins),
// then the replacement is made or nothing is. `sameAlbum`: its kind and album id (null: none). Losing the claim with
// nothing running answers `alreadyRetried`; an insert meeting the album's one active job rolls back and answers it.
// `createReplacement` should copy `discoveryBatchId`, so the user always sees the failed job or its replacement.
export async function retryOnce<T>(
    failedJob: { id: string; userId: string; discoveryBatchId: string | null },
    sameAlbum: { type: string; targetMbid: string } | null,
    createReplacement: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<RetryOutcome<T>> {
    const key = sameAlbum && { userId: failedJob.userId, discoveryBatchId: failedJob.discoveryBatchId, ...sameAlbum };
    try {
        return await prisma.$transaction(async (tx): Promise<RetryOutcome<T>> => {
            // The week's batch-row lock, before the claim, puts this transaction before checkBatchCompletion's jobs
            // re-read or after its move; after the move or any committed ending it refuses. A replacement committed
            // before `failBatch`'s write is stopped by it (ticket 88, "A tray retry landing between a failed week's
            // download stop and its ending runs into the ended week"). P2002 recovery creates no job.
            if (failedJob.discoveryBatchId) {
                const week = await lockBatch(tx, failedJob.discoveryBatchId);
                if (week !== WEEK_TAKING_RETRIES) return { refused: WEEK_ENDED };
            }
            // The claim comes before anything is created: a second retry waits here for the first to commit, then finds
            // the job cleared.
            const claimed = await tx.downloadJob.updateMany({ where: { id: failedJob.id, cleared: false }, data: { cleared: true } });
            const running = key ? await findActive(key, tx) : null;
            if (running) return { running };
            if (claimed.count === 0) return { alreadyRetried: true };
            return { replacement: await createReplacement(tx) };
        });
    } catch (error: any) {
        // The insert met the one active job an album may have. Its transaction rolled back whole, so the failed job is
        // not yet cleared: clear it only when the job that won is still running.
        if (error?.code !== "P2002" || !key) throw error;
        return prisma.$transaction(async (tx): Promise<RetryOutcome<T>> => {
            const running = await findActive(key, tx);
            if (!running) {
                // Either the winner has ended since, or the conflict was another unique key: the log says which.
                logger.warn(`[Retry] The replacement for job ${failedJob.id} conflicted and no job of the album is running:`, error?.message);
                return { alreadyRetried: true };
            }
            await tx.downloadJob.updateMany({ where: { id: failedJob.id, cleared: false }, data: { cleared: true } });
            return { running };
        });
    }
}

/** The start of the stand-in album id a retried import job gets when its album has no MusicBrainz id. */
export const NO_ALBUM_ID = "retry_";

/** A failed job of the person's that a retry may start from, or null: it is not theirs, not failed, or not there. */
export function findRetryable(userId: string, id: string) {
    return prisma.downloadJob.findFirst({
        where: { id, userId, status: { in: FAILED_STATUSES } },
        include: { discoveryBatch: { select: { status: true } } },
    });
}

/** The one status a Discover week takes a retry of its job in: after it, the week no longer reads its jobs. */
const WEEK_TAKING_RETRIES = "downloading";

/** The reason a retry of a Discover job is refused once its week has ended, naming the week's own way back. */
export const WEEK_ENDED =
    "Cannot retry: this Discover week has ended. Retry its unavailable albums from the Discover page.";

/** What trying a failed job again means, or why it cannot be tried. `refused` is the reason to give the person. */
export type RetryPlan =
    | { kind: "pending-track"; playlistId: string; pendingTrackId: string }
    /**
     * A Spotify import album: Soulseek first, then Lidarr when `targetMbid` is a real album id (null when it has none).
     */
    | { kind: "import"; artistName: string; albumTitle: string; targetMbid: string | null }
    | { kind: "album"; targetMbid: string; artistName: string; albumTitle: string }
    /** A manual download of one peer's file, run again from what it kept. */
    | { kind: "manual"; file: ManualFile }
    | { refused: string };

// Says what a retry of a failed job is. A pending song needs the song; a Spotify import album its names; a library
// album its album id, with artist and title from its record, else its "Artist - Album" subject split at the first " - "
// A manual Soulseek file needs the peer file it kept, else is refused. A job of a Discover week is refused once the
// week has left downloading (`discoveryBatch`, as `findRetryable` reads it).
export function planRetry(job: {
    type: string;
    subject: string;
    targetMbid: string | null;
    metadata: Prisma.JsonValue;
    discoveryBatchId: string | null;
    discoveryBatch: { status: string } | null;
}): RetryPlan {
    if (job.discoveryBatchId && job.discoveryBatch?.status !== WEEK_TAKING_RETRIES) return { refused: WEEK_ENDED };
    if (job.type === MANUAL_SOULSEEK_TYPE) {
        const file = manualFileOf(job);
        return file ? { kind: "manual", file } : { refused: `Cannot retry: ${SEARCH_AGAIN}` };
    }
    const metadata = metadataOf(job);

    if (metadata.downloadType === "pending-track-retry") {
        const playlistId = textOf(metadata, "playlistId");
        const pendingTrackId = textOf(metadata, "pendingTrackId");
        if (!playlistId || !pendingTrackId) return { refused: "Cannot retry: missing playlistId or pendingTrackId" };
        return { kind: "pending-track", playlistId, pendingTrackId };
    }

    if (metadata.downloadType === "spotify_import") {
        const artistName = textOf(metadata, "artistName");
        const albumTitle = textOf(metadata, "albumTitle");
        if (!artistName || !albumTitle) return { refused: "Cannot retry: missing artist/album info" };
        // A placeholder id is no album: nothing running can share it, and Lidarr has nothing to look for.
        const hasAlbumId = !!job.targetMbid && !job.targetMbid.startsWith(NO_ALBUM_ID);
        return { kind: "import", artistName, albumTitle, targetMbid: hasAlbumId ? job.targetMbid : null };
    }

    if (!job.targetMbid) return { refused: "Cannot retry: missing album MBID" };
    const split = job.subject.indexOf(" - ");
    return {
        kind: "album",
        targetMbid: job.targetMbid,
        artistName: textOf(metadata, "artistName") ?? (split > 0 ? job.subject.slice(0, split) : job.subject),
        albumTitle: textOf(metadata, "albumTitle") ?? (split > 0 ? job.subject.slice(split + 3) : job.subject),
    };
}

// Retries a failed album job once (`retryOnce`), making its replacement from the plan. A library copy waits pending for
// the download manager to start it; a Spotify import copy is already running, because the caller searches Soulseek at
// once, so Soulseek holds it. Either keeps the failed job's metadata less the marks of its failure. A Discover week's
// replacement is made claimed with a token of its own (`claimWeekPending`), so the caller starts it, not a rerun.
export function retryAlbum(
    failed: {
        id: string;
        userId: string;
        type: string;
        subject: string;
        targetMbid: string | null;
        artistMbid: string | null;
        discoveryBatchId: string | null;
        metadata: Prisma.JsonValue;
    },
    plan: Extract<RetryPlan, { kind: "import" | "album" }>
): Promise<RetryOutcome<Awaited<ReturnType<typeof create>>>> {
    const base = { userId: failed.userId, artistMbid: failed.artistMbid, discoveryBatchId: failed.discoveryBatchId };
    const metadata = {
        ...withoutFailureMarks(failed.metadata),
        ...(failed.discoveryBatchId && { [WEEK_CLAIM]: randomUUID() }),
    } as Prisma.InputJsonObject;
    if (plan.kind === "import") {
        return retryOnce(failed, plan.targetMbid ? { type: "album", targetMbid: plan.targetMbid } : null, (tx) =>
            create(
                {
                    ...base,
                    type: "album",
                    targetMbid: failed.targetMbid || `${NO_ALBUM_ID}${randomUUID()}`,
                    subject: `${plan.artistName} - ${plan.albumTitle}`,
                    status: "processing",
                    metadata: { ...metadata, retryAttempt: true, currentSource: "soulseek" },
                },
                tx
            )
        );
    }
    return retryOnce(failed, { type: failed.type, targetMbid: plan.targetMbid }, (tx) =>
        create({ ...base, type: failed.type, targetMbid: plan.targetMbid, subject: failed.subject, metadata }, tx)
    );
}

/** How long an album that failed is left alone before a request to download it again may start it. */
const RECENT_FAILURE_MS = 30_000;

/**
 * Whether the person's library job for this target failed in the last 30 seconds, so a request to download it again
 * waits. It locks the row it finds, skipping rows another transaction holds. Pass the transaction's client.
 */
export async function recentlyFailed(key: ActiveKey, db: Pick<Prisma.TransactionClient, "$queryRaw">): Promise<boolean> {
    const found = await db.$queryRaw<{ id: string }[]>`
        SELECT id
        FROM "DownloadJob"
        WHERE "targetMbid" = ${key.targetMbid}
          AND "userId" = ${key.userId}
          AND type = ${key.type}
          AND "discoveryBatchId" IS NOT DISTINCT FROM ${key.discoveryBatchId ?? null}::text
          AND status = ANY(${FAILED_STATUSES}::text[])
          AND "completedAt" >= ${new Date(Date.now() - RECENT_FAILURE_MS)}
        FOR UPDATE SKIP LOCKED
    `;
    return found.length > 0;
}

const DEFAULT_MAX_ATTEMPTS = 3;

/** How many releases Lidarr may try for one of the person's jobs before it fails: their own setting, or three. */
async function attemptLimit(userId: string): Promise<number> {
    const config = await prisma.userDiscoverConfig.findUnique({ where: { userId }, select: { maxRetryAttempts: true } });
    return config?.maxRetryAttempts ?? DEFAULT_MAX_ATTEMPTS;
}

/** The metadata column with `patch` merged in: a null value clears its field, an undefined one is ignored. `extra`,
 * a jsonb expression over the stored row, is merged in last. */
function mergedMetadata(patch: Record<string, unknown>, extra?: Prisma.Sql): Prisma.Sql {
    const nulls = Object.keys(patch).filter((k) => patch[k] === null);
    const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null && v !== undefined));
    const merged = Prisma.sql`((CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) - ${nulls}::text[]) || ${JSON.stringify(set)}::jsonb`;
    return extra ? Prisma.sql`${merged} || ${extra}` : merged;
}

/** The metadata field naming the try that handed a Discover week's pending job to acquisition. */
const WEEK_CLAIM = "weekClaim";

/**
 * Claims, for one try of a week's start (`token`), the week's pending jobs no try has claimed, in one statement:
 * a second try claiming at once finds them taken. The status stays pending (the album queue's wait). A claimed job
 * `hold` puts back to pending keeps its claim: `resume` starts it, not a rerun of the week's start.
 */
export function claimWeekPending(batchId: string, token: string): Promise<{ id: string; metadata: Prisma.JsonValue }[]> {
    return prisma.$queryRaw`
        WITH claimed AS (
            UPDATE "DownloadJob" SET metadata = ${mergedMetadata({ [WEEK_CLAIM]: token })}
            WHERE "discoveryBatchId" = ${batchId} AND status = 'pending'
              AND NOT coalesce(jsonb_typeof(metadata) = 'object' AND metadata ? ${WEEK_CLAIM}, false)
            RETURNING id, metadata, "createdAt"
        )
        SELECT id, metadata FROM claimed ORDER BY "createdAt", id
    `;
}

/** Drops a job's week claim, only while `token`'s try still holds it, so a rerun of the week's start claims it. */
export async function dropWeekClaim(id: string, token: string): Promise<void> {
    await prisma.$executeRaw`
        UPDATE "DownloadJob" SET metadata = ${mergedMetadata({ [WEEK_CLAIM]: null })}
        WHERE id = ${id} AND metadata -> ${WEEK_CLAIM} = ${JSON.stringify(token)}::jsonb
    `;
}

/** Merges fields into a job's metadata in the database. A null value clears the field. */
export async function mergeMetadata(id: string, patch: Record<string, unknown>): Promise<void> {
    await prisma.$executeRaw`UPDATE "DownloadJob" SET metadata = ${mergedMetadata(patch)} WHERE id = ${id}`;
}

/** Merges fields into an active job's metadata, as `mergeMetadata` does; false when the job has settled. */
export async function mergeActiveMetadata(id: string, patch: Record<string, unknown>): Promise<boolean> {
    const count = await prisma.$executeRaw`
        UPDATE "DownloadJob" SET metadata = ${mergedMetadata(patch)}
        WHERE id = ${id} AND status = ANY(${ACTIVE_STATUSES}::text[])
    `;
    return count > 0;
}

/** The fields a job's Lidarr search leaves in its metadata; null clears one. */
export type SearchFields = Partial<{
    searchCommandId: number | string | null;
    searchStartedAt: string | null;
    searchFinishedAt: string | null;
    searchedFor: string | null;
    searchCheckFailing: { commandId: number | string; since: number; lastAt: number } | null;
}>;

/**
 * Merges search fields into a job still on Lidarr's side and not carried by Soulseek. False when it is not, and
 * nothing is written, so a search sent for a job that has since left Lidarr leaves no command on it.
 */
export async function recordSearch(id: string, fields: SearchFields): Promise<boolean> {
    const count = await prisma.$executeRaw`
        UPDATE "DownloadJob" SET metadata = ${mergedMetadata(fields)}
        WHERE id = ${id} AND ${STILL_WITH_LIDARR} AND NOT ${CARRIED_BY_SOULSEEK}
    `;
    return count > 0;
}

/**
 * Records the stop these jobs owe at Lidarr, active or settled, in one statement; a settled job keeps its outcome.
 * A remove replaces any stop already owed; a cancel never does, so a person's earlier remove stands.
 */
export async function markStopOwed(ids: string[], owed: StopOwed): Promise<void> {
    if (ids.length === 0) return;
    await prisma.$executeRaw`
        UPDATE "DownloadJob" SET metadata = ${mergedMetadata({ stopOwed: owed })}
        WHERE id = ANY(${ids}::text[]) AND (${owed.remove} OR NOT ${OWES_STOP})
    `;
}

/** Forgets the stop each of these jobs owes, in one statement, only on a row `remove` has taken off the list: the
 * remove paid it. A row still on the list keeps its mark, so a remove that failed stays owed. A hidden row is settled
 * and takes nothing new, so a mark landing after the hide owes holds the caller's stop has had Lidarr let go of. */
export async function clearStopOwedOfRemoved(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await prisma.$executeRaw`
        UPDATE "DownloadJob" SET metadata = ${mergedMetadata({ stopOwed: null })}
        WHERE id = ANY(${ids}::text[]) AND cleared AND ${OWES_STOP}
    `;
}

/** Forgets the stop each of these jobs owes, in one statement, unless it is a remove: what a cancel Lidarr let go of
 * forgets, so a person's remove marked while the cancel was asked stands. */
export async function clearStopOwedUnlessRemove(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await prisma.$executeRaw`
        UPDATE "DownloadJob" SET metadata = ${mergedMetadata({ stopOwed: null })}
        WHERE id = ANY(${ids}::text[]) AND ${OWES_STOP} AND NOT ${OWES_REMOVE}
    `;
}

/** Which of these jobs owe a remove at Lidarr, read now. */
export async function findOwingRemove(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await prisma.$queryRaw<JobRef[]>`
        SELECT id FROM "DownloadJob" WHERE id = ANY(${ids}::text[]) AND ${OWES_REMOVE}
    `;
    return rows.map((row) => row.id);
}

/** Forgets the stop this job owed as read, if it owed one; a mark changed since (a remove made meanwhile) stands.
 * A retry's replacement forgets it a different way: `FAILURE_MARKS` clears it with the rest. */
export async function revokeStopOwed(job: { id: string; metadata?: Prisma.JsonValue }): Promise<void> {
    if (!stopOwedOf(job)) return;
    await prisma.$executeRaw`
        UPDATE "DownloadJob" SET metadata = ${mergedMetadata({ stopOwed: null })}
        WHERE id = ${job.id} AND metadata -> 'stopOwed' = ${JSON.stringify(metadataOf(job).stopOwed)}::jsonb
    `;
}

/** What every move returns of a job (`SettledJob`). */
const SETTLED_COLUMNS = Prisma.sql`id, "userId", type, subject, "discoveryBatchId", status, error, "targetMbid", "artistMbid", metadata`;

/** Moves the jobs that are in one of the `from` states, in one statement, and returns the ones it moved. `also` narrows
 * the rows; `extra` joins the merged metadata (`mergedMetadata`'s own `extra`). */
async function settle(
    jobs: JobRef[],
    from: string[],
    columns: Prisma.Sql,
    patch: Record<string, unknown>,
    also: Prisma.Sql = Prisma.empty,
    extra?: Prisma.Sql,
    db: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma
): Promise<SettledJob[]> {
    const ids = [...new Set(jobs.map((j) => j.id))];
    if (ids.length === 0) return [];
    return db.$queryRaw<SettledJob[]>`
        UPDATE "DownloadJob"
        SET ${columns}, metadata = ${mergedMetadata(patch, extra)}
        WHERE id = ANY(${ids}::text[]) AND status = ANY(${from}::text[]) ${also}
        RETURNING ${SETTLED_COLUMNS}
    `;
}

/**
 * The job starts: it was pending or already running, and now holds an album in Lidarr. A job counts as a library
 * download unless it already says otherwise. Returns false when the job was not in a state to start, or Lidarr gave
 * up on it (`fallBack`).
 */
export async function start(id: string, started: StartInput):Promise<boolean> {
    const now = new Date();
    const patch = { ...started.metadata, startedAt: now.toISOString() };
    const count = await prisma.$executeRaw`
        UPDATE "DownloadJob"
        SET "correlationId" = ${started.correlationId}::text,
            status = 'processing',
            "startedAt" = ${now},
            "lidarrAlbumId" = ${started.lidarrAlbumId}::int,
            "lidarrRef" = coalesce(${started.lidarrRef ?? null}::text, "lidarrRef"),
            "artistMbid" = coalesce(${started.artistMbid ?? null}::text, "artistMbid"),
            attempts = greatest(attempts, 1),
            metadata = ${mergedMetadata(
                patch,
                Prisma.sql`jsonb_build_object('downloadType', coalesce(nullif(metadata->>'downloadType', ''), 'library'))`
            )}
        WHERE id = ${id} AND ${STILL_WITH_LIDARR}
    `;
    return count > 0;
}

/**
 * The job's download starts in this process (Soulseek): it was pending or already running, and now runs, its
 * `STALLED_AFTER_MS` clock (`failStalled`) starting again. `patch`, when given, joins its metadata. False when it
 * could not start.
 */
export async function startInProcess(id: string, patch: Record<string, unknown> = {}): Promise<boolean> {
    const now = new Date();
    const started = await settle(
        [{ id }],
        ACTIVE_STATUSES,
        Prisma.sql`status = 'processing', "startedAt" = ${now}, attempts = greatest(attempts, 1)`,
        { ...patch, startedAt: now.toISOString() }
    );
    return started.length > 0;
}

// Lidarr parked the jobs' download for a person (tracks missing, or an import it only half did): the jobs stay running
// and wait. A job parks once however many paths reach it, and tells the user once, through the notification policy,
// when it first waits. Returns the jobs it parked.
export function park(jobs: JobRef[], reason: string): Promise<SettledJob[]> {
    return moving(async () => {
        const why = reason.trim() || "Lidarr is holding it";
        // A job is parked when it has the field, whatever its text says.
        const parked = await settle(
            jobs,
            ["processing"],
            Prisma.sql`status = status`,
            { parked: why, statusText: `Waiting in Lidarr: ${why}` },
            Prisma.sql`AND NOT (coalesce(metadata, '{}'::jsonb) ? 'parked')`
        );
        for (const job of parked) await tellUser(job, "parked", why);
        return parked;
    });
}

// Held for Lidarr: `hold` set it and no `resume` has claimed it. The SQL and the predicate are one rule.
const HELD_FOR_LIDARR = Prisma.sql`coalesce(metadata @> '{"waitingForLidarr": true}'::jsonb, false)`;

/** What a held job's status text starts with; a reason may follow it. */
export const HELD_LABEL = "Waiting for Lidarr";

/**
 * Lidarr is down or unhealthy: the jobs wait as pending until the health monitor resumes them. `patch` joins their
 * metadata; `watched`, an album Lidarr was set watching before it failed, is kept so a stop lets it go. A job already
 * settled, or one Lidarr gave up on, is left alone. Nobody is told: nothing has happened to the download.
 */
export async function hold(jobs: JobRef[], patch: Record<string, unknown> = {}, watched?: number): Promise<SettledJob[]> {
    const columns = Prisma.sql`status = 'pending', "lidarrAlbumId" = coalesce(${watched ?? null}::int, "lidarrAlbumId")`;
    return settle(jobs, ACTIVE_STATUSES, columns, {
        statusText: HELD_LABEL,
        ...patch,
        waitingForLidarr: true,
    }, Prisma.sql`AND NOT ${LIDARR_GAVE_UP}`);
}

/**
 * A held job is claimed for its next start: it stops being held and records when it began waiting to run. A job
 * two paths resume is claimed by one, and one that is not held is left alone.
 */
export async function resume(jobs: JobRef[]): Promise<SettledJob[]> {
    return settle(
        jobs,
        ["pending"],
        Prisma.sql`status = status`,
        { waitingForLidarr: null, pendingSince: new Date().toISOString() },
        Prisma.sql`AND ${HELD_FOR_LIDARR}`
    );
}

/** A job `fallBack` took, with the download and album Lidarr held of it when taken. */
export type FallenBackJob = SettledJob & { heldRef: string | null; heldAlbumId: number | null };

/**
 * Each job leaves Lidarr once, for Soulseek to carry on in this process; `lidarr` (why) is kept for a double failure.
 * Its Lidarr search is forgotten whole (`recordSearch` writes none after). Nobody is told. Each comes back with what
 * Lidarr held of it, read under the row's lock: a `start` or `grab` committed before the lock is in it, and one after
 * passes the job by (`LIDARR_GAVE_UP`). `db` owes it in the same transaction.
 */
export async function fallBack(
    jobs: JobRef[],
    lidarr: { reason: string; statusText?: string },
    db: Pick<Prisma.TransactionClient, "$queryRaw">
): Promise<FallenBackJob[]> {
    const ids = [...new Set(jobs.map((j) => j.id))];
    if (ids.length === 0) return [];
    const patch = {
        currentSource: "soulseek",
        lidarrGaveUp: lidarr,
        waitingForLidarr: null,
        parked: null,
        searchCommandId: null,
        searchStartedAt: null,
        searchCheckFailing: null,
        searchFinishedAt: null,
        searchedFor: null,
        statusText: "Trying Soulseek",
    };
    return db.$queryRaw<FallenBackJob[]>`
        UPDATE "DownloadJob"
        SET status = 'processing', "startedAt" = ${new Date()}, "lidarrRef" = NULL, "lidarrAlbumId" = NULL,
            metadata = ${mergedMetadata(patch)}
        FROM (
            SELECT id AS "heldId", "lidarrRef" AS "heldRef", "lidarrAlbumId" AS "heldAlbumId"
            FROM "DownloadJob" WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE
        ) held
        WHERE id = held."heldId" AND ${STILL_WITH_LIDARR}
        RETURNING ${SETTLED_COLUMNS}, held."heldRef", held."heldAlbumId"
    `;
}

/** Whether the job waits as pending for Lidarr to come back (`hold`). */
export function isHeldForLidarr(job: { metadata: Prisma.JsonValue }): boolean {
    return metadataOf(job).waitingForLidarr === true;
}

/** Whether `fallBack` took the job from Lidarr (`LIDARR_GAVE_UP` in TypeScript): its mark is an object. */
export function lidarrGaveUpOn(job: { metadata: Prisma.JsonValue }): boolean {
    const mark = metadataOf(job).lidarrGaveUp;
    return !!mark && typeof mark === "object" && !Array.isArray(mark);
}

/** Whether Soulseek is downloading the job (`fallBack`, or Soulseek first), so Lidarr's events are not its own. */
export function isCarriedBySoulseek(job: { metadata: Prisma.JsonValue }): boolean {
    const source: DownloadSource = "soulseek";
    return metadataOf(job).currentSource === source;
}

/** The fields of a job its album request is read from. */
export type AlbumJobFields = { targetMbid: string | null; metadata: Prisma.JsonValue };

/** The album a job asks for, as its row and metadata hold it; a name it lacks is absent. */
export function albumRequestOf(job: AlbumJobFields): {
    artistName?: string;
    albumTitle?: string;
    mbid?: string;
    requestedTracks?: Array<{ title: string; position?: number }>;
} {
    const metadata = metadataOf(job);
    const tracks = Array.isArray(metadata.requestedTracks) ? metadata.requestedTracks : undefined;
    return {
        artistName: textOf(metadata, "artistName"),
        albumTitle: textOf(metadata, "albumTitle"),
        mbid: job.targetMbid ?? undefined,
        ...(tracks && { requestedTracks: tracks as Array<{ title: string; position?: number }> }),
    };
}

/** The jobs held for Lidarr, oldest first. */
export function findHeld(): Promise<Prisma.DownloadJobGetPayload<object>[]> {
    return prisma.$queryRaw`
        SELECT * FROM "DownloadJob" WHERE status = 'pending' AND ${HELD_FOR_LIDARR} ORDER BY "createdAt" ASC
    `;
}

/** Whether the job is still pending or processing; false for one deleted. */
export async function stillActive(id: string): Promise<boolean> {
    const job = await prisma.downloadJob.findUnique({ where: { id }, select: { status: true } });
    return !!job && isActive(job.status);
}

/** `stillActive`, but a read that fails is logged at warn and counts as active: the caller carries on. */
export function stillActiveOrTrue(id: string): Promise<boolean> {
    return stillActive(id).catch((error) => {
        logger.warn(`[Downloads] Could not read whether job ${id} is still active; counting it active: ${error?.message ?? error}`);
        return true;
    });
}

/** A job a grab took, with its status and metadata as the grab found them (read under the grab's row lock). */
export type GrabbedJob = SettledJob & { before: { status: string; metadata: Prisma.JsonValue } };

// Lidarr grabbed a release: the jobs still waiting for its album take the download. A settled job, one that already
// has a download, or one Lidarr gave up on is left alone, so two grabs of one album do not both claim it. A job
// waiting for missing tracks follows the new download (its park and status text go); a bundle, once seen, stays.
export async function grab(
    jobs: JobRef[],
    grabbed: { downloadId: string; lidarrAlbumId: number; albumMbid: string; bundle: boolean }
): Promise<GrabbedJob[]> {
    const { downloadId, lidarrAlbumId, albumMbid, bundle } = grabbed;
    const ids = [...new Set(jobs.map((j) => j.id))];
    if (ids.length === 0) return [];
    return prisma.$transaction(async (tx) => {
        const found = await tx.$queryRaw<{ id: string; status: string; metadata: Prisma.JsonValue }[]>`
            SELECT id, status, metadata FROM "DownloadJob" WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE
        `;
        const taken = await settle(
            jobs,
            ACTIVE_STATUSES,
            Prisma.sql`status = 'processing',
                "lidarrRef" = ${downloadId}::text,
                "lidarrAlbumId" = coalesce(${lidarrAlbumId || null}::int, "lidarrAlbumId"),
                "targetMbid" = coalesce(nullif("targetMbid", ''), nullif(${albumMbid}::text, ''), "targetMbid")`,
            {
                parked: null,
                statusText: null,
                waitingForLidarr: null,
                downloadId,
                lidarrMbid: albumMbid,
                grabbedAt: new Date().toISOString(),
                grabbedAsBundle: bundle,
                ...(bundle ? { hadBundle: true } : {}),
            },
            Prisma.sql`AND "lidarrRef" IS NULL AND NOT ${LIDARR_GAVE_UP}`,
            undefined,
            tx
        );
        const was = new Map(found.map((f) => [f.id, f]));
        return taken.map((t) => ({ ...t, before: { status: was.get(t.id)!.status, metadata: was.get(t.id)!.metadata } }));
    });
}

/** What a grab writes into a job's metadata, and so what `ungrab` puts back. */
const GRAB_FIELDS = [
    "parked", "statusText", "waitingForLidarr", "downloadId", "lidarrMbid", "grabbedAt", "grabbedAsBundle", "hadBundle",
] as const;

// Takes a grab back: each job taken goes back to the status and the metadata fields the grab found, with no download,
// but only while it still holds that download (a job anything moved since is left alone). The album ids a grab filled
// in stay. Answers how many jobs it restored.
export async function ungrab(taken: GrabbedJob[], downloadId: string): Promise<number> {
    let restored = 0;
    for (const job of taken) {
        const was = metadataOf(job.before);
        const patch = Object.fromEntries(GRAB_FIELDS.map((field) => [field, was[field] ?? null]));
        restored += await prisma.$executeRaw`
            UPDATE "DownloadJob"
            SET status = ${job.before.status}, "lidarrRef" = NULL, metadata = ${mergedMetadata(patch)}
            WHERE id = ${job.id} AND status = 'processing' AND "lidarrRef" = ${downloadId}
        `;
    }
    return restored;
}

/** What `countFailedRelease` found: the job as the row now has it, and whether it has used its last release. */
export type ReleaseCount = { attempts: number; metadata: Prisma.JsonValue; exhausted: boolean; counted: boolean };

// Counts a failed release against a running job: it lets go of the download (`downloadId`, kept in its history) and
// uses one attempt. A job at the person's limit keeps its count and is marked `releasesExhausted`. A release reported
// again writes nothing (`counted: false`) and answers the job's standing. One locked statement judges it, so two
// failed releases cannot both take the last attempt. A job not running answers null.
export async function countFailedRelease(
    job: { id: string; userId: string },
    release: { downloadId: string; reason: string },
    db: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma
): Promise<ReleaseCount | null> {
    const { downloadId, reason } = release;
    const limit = await attemptLimit(job.userId);
    const spent = Prisma.sql`cur.before >= ${limit}::int`;
    const attempts = Prisma.sql`(CASE WHEN ${spent} THEN j.attempts ELSE j.attempts + 1 END)`;
    const rows = await db.$queryRaw<{ attempts: number; metadata: Prisma.JsonValue; exhausted: boolean }[]>`
        WITH cur AS (
            SELECT id, attempts AS before
            FROM "DownloadJob"
            WHERE id = ${job.id}
              AND status = 'processing'
              AND NOT (coalesce(metadata->'previousDownloadIds', '[]'::jsonb) ? ${downloadId})
            FOR UPDATE
        )
        UPDATE "DownloadJob" j
        SET "lidarrRef" = NULL,
            attempts = ${attempts},
            metadata = ${mergedMetadata(
                { parked: null, lastError: reason },
                Prisma.sql`jsonb_build_object(
                    'previousDownloadIds', coalesce(j.metadata->'previousDownloadIds', '[]'::jsonb) || to_jsonb(${downloadId}::text),
                    'statusText', ${SOURCE_LABEL.lidarr}::text || ' #' || (${attempts}),
                    'releasesExhausted', ${spent}
                ) || (CASE WHEN ${spent} THEN '{}'::jsonb ELSE jsonb_build_object('startedAt', ${new Date().toISOString()}::text) END)`
            )}
        FROM cur
        WHERE j.id = cur.id
        RETURNING j.attempts, j.metadata, ${spent} AS exhausted
    `;
    if (rows[0]) return { ...rows[0], counted: true };
    const already = await db.$queryRaw<{ attempts: number; metadata: Prisma.JsonValue; exhausted: boolean }[]>`
        SELECT attempts, metadata, coalesce(metadata -> 'releasesExhausted' = 'true'::jsonb, false) AS exhausted
        FROM "DownloadJob"
        WHERE id = ${job.id} AND status = 'processing' AND coalesce(metadata->'previousDownloadIds', '[]'::jsonb) ? ${downloadId}
    `;
    return already[0] ? { ...already[0], counted: false } : null;
}

/**
 * Moves a running job off the download it holds (`downloadId`) onto `next` (none, when let go), recording it among its
 * previous ones. Only while the job still holds it. Returns whether this call moved it.
 */
export async function releaseDownload(id: string, downloadId: string, next: string | null = null): Promise<boolean> {
    const released = await prisma.$executeRaw`
        UPDATE "DownloadJob"
        SET "lidarrRef" = ${next}::text,
            metadata = jsonb_set(
                coalesce(metadata, '{}'::jsonb),
                '{previousDownloadIds}',
                CASE WHEN coalesce(metadata->'previousDownloadIds', '[]'::jsonb) ? ${downloadId}
                     THEN metadata->'previousDownloadIds'
                     ELSE coalesce(metadata->'previousDownloadIds', '[]'::jsonb) || to_jsonb(${downloadId}::text) END
            )
        WHERE id = ${id} AND status = 'processing' AND "lidarrRef" = ${downloadId}
    `;
    return released > 0;
}

/** Records the artist a job's album belongs to, unless the job already has one. */
export async function noteArtist(id: string, artistMbid: string): Promise<void> {
    await prisma.downloadJob.updateMany({ where: { id, artistMbid: null }, data: { artistMbid } });
}

/**
 * The jobs complete. A job another path already settled is left alone, so nobody is
 * told twice. `extra` joins the jobs' metadata.
 */
export function complete(jobs: JobRef[], extra: Record<string, unknown> = {}): Promise<SettledJob[]> {
    return moving(async () => {
        const settled = await settleCompleted(jobs, extra, prisma);
        await tellCompleted(settled);
        return settled;
    });
}

/**
 * `complete`'s write alone, in the caller's transaction (`db`) so it can owe something in the same commit. Nobody is
 * told: once it commits, `announceCompleted` tells of the jobs it returned. `unlessCarried` leaves a job Lidarr or
 * Soulseek has taken since the caller read it (the library check's own test of a job): one with a Lidarr album that
 * is no longer held, or one Soulseek carries.
 */
export function settleCompleted(
    jobs: JobRef[],
    extra: Record<string, unknown>,
    db: Pick<Prisma.TransactionClient, "$queryRaw">,
    { unlessCarried = false }: { unlessCarried?: boolean } = {}
): Promise<SettledJob[]> {
    const completedAt = new Date();
    return settle(
        jobs,
        ACTIVE_STATUSES,
        Prisma.sql`status = 'completed', error = NULL, "completedAt" = ${completedAt}`,
        { ...extra, parked: null, completedAt: completedAt.toISOString() },
        unlessCarried
            ? Prisma.sql`AND ("lidarrAlbumId" IS NULL OR ${HELD_FOR_LIDARR}) AND NOT ${CARRIED_BY_SOULSEEK}`
            : Prisma.empty,
        undefined,
        db
    );
}

/** Tells of the jobs `settleCompleted` returned, once its transaction has committed. */
export function announceCompleted(settled: SettledJob[]): Promise<void> {
    return moving(() => tellCompleted(settled));
}

/** Holds a caller's whole completion, its transaction through `announceCompleted`, where `whenIdle` can see it. */
export function completing<T>(run: () => Promise<T>): Promise<T> {
    return moving(run);
}

async function tellCompleted(settled: SettledJob[]): Promise<void> {
    tellListeners(completeListeners, settled, "complete");
    await tell(settled, "complete");
}

/**
 * The jobs fail with `error`. A job another path already settled is left alone.
 * `patch` joins the jobs' metadata; its statusText replaces the default, which is the error.
 */
export function fail(jobs: JobRef[], error: string, patch: Record<string, unknown> = {}): Promise<SettledJob[]> {
    return failMerging(jobs, error, patch);
}

/** `fail` with `also` held in the write and `extra` joined to the merged metadata (`mergedMetadata`'s). */
function failMerging(
    jobs: JobRef[], error: string, patch: Record<string, unknown>, also = Prisma.empty, extra?: Prisma.Sql
): Promise<SettledJob[]> {
    return moving(async () => {
        const settled = await settle(
            jobs,
            ACTIVE_STATUSES,
            Prisma.sql`status = 'failed', error = ${error}, "completedAt" = now()`,
            { statusText: error, ...patch, failedAt: new Date().toISOString() },
            also,
            extra
        );
        await tell(settled, "failed", error);
        return settled;
    });
}

type SettledListener = (jobs: SettledJob[]) => void;
const stopListeners = new Set<SettledListener>();
const completeListeners = new Set<SettledListener>();

function addListener(listeners: Set<SettledListener>, listener: SettledListener): () => void {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

/** Tells each listener of the jobs a move settled; a listener that throws is logged and never stops the move. */
function tellListeners(listeners: Set<SettledListener>, settled: SettledJob[], move: string): void {
    for (const listener of listeners) {
        try {
            listener(settled);
        } catch (error) {
            logger.error(`A ${move} listener threw:`, error);
        }
    }
}

/**
 * Registers work in this process to be told, at once, of the jobs each `cancel` (and so each `remove`), `failAndStop`
 * or `failStalled` settled, so it can stop their downloads. Returns a remover.
 */
export function onStopped(listener: SettledListener): () => void {
    return addListener(stopListeners, listener);
}

/** Registers work in this process to be told, at once, of the jobs each `complete` settled. Returns a remover. */
export function onCompleted(listener: SettledListener): () => void {
    return addListener(completeListeners, listener);
}

const CANCELLED_BY_USER = "Cancelled by user";

// The user (or a cleanup on their behalf) stops the jobs. They end as failed with the reason, marked cancelled in their
// metadata, plus any `patch` (a caller settling a debt passes one to clear it). The user is not told: the
// notification policy keeps quiet for a cancel. Work in this process that registered through `onStopped` is told of
// the jobs it settled. The caller does the Lidarr side (the download manager's stopAtLidarr).
export function cancel(jobs: JobRef[], reason = CANCELLED_BY_USER, patch: Record<string, unknown> = {}): Promise<SettledJob[]> {
    return cancelWhere(jobs, reason, patch);
}

/** `cancel` for the jobs a cancel at Lidarr let go of, forgetting the stop they owed, except a job owing a remove when
 * this lands: a person's remove marked while Lidarr was asked is the caller's to settle (`findOwingRemove`). */
export function cancelUnlessRemoveOwed(jobs: JobRef[], reason: string): Promise<SettledJob[]> {
    return cancelWhere(jobs, reason, { stopOwed: null }, Prisma.sql`AND NOT ${OWES_REMOVE}`);
}

/** `cancel` of only the jobs `also` lets through. */
function cancelWhere(
    jobs: JobRef[], reason: string, patch: Record<string, unknown>, also = Prisma.empty
): Promise<SettledJob[]> {
    return moving(async () => {
        const settled = await settle(
            jobs,
            ACTIVE_STATUSES,
            Prisma.sql`status = 'failed', error = ${reason}, "completedAt" = now()`,
            { statusText: "Cancelled", cancelled: true, failedAt: new Date().toISOString(), ...patch },
            also
        );
        tellListeners(stopListeners, settled, "cancel");
        await tell(settled, "cancel", reason);
        return settled;
    });
}

/** `fail` (with its `patch`), told as a failure, for jobs whose downloads should stop: work registered through
 * `onStopped` is told of the jobs it settled. Each job owing no stop owes `owed`, in the same write: like
 * `markStopOwed`'s cancel, it never replaces a stop already owed, so a remove marked since the caller read the jobs
 * stands. `also` is a further `AND` condition each write holds. The caller does the Lidarr side. */
export async function failAndStop(
    jobs: JobRef[],
    error: string,
    owed: StopOwed,
    patch: Record<string, unknown> = {},
    also = Prisma.empty
): Promise<SettledJob[]> {
    const oweUnlessOwing = Prisma.sql`CASE WHEN ${OWES_STOP} THEN '{}'::jsonb
        ELSE jsonb_build_object('stopOwed', ${JSON.stringify(owed)}::jsonb) END`;
    const settled = await failMerging(jobs, error, patch, also, oweUnlessOwing);
    tellListeners(stopListeners, settled, "failAndStop");
    return settled;
}

/** Why `failInterrupted` failed a job, worded for the person who started it. */
const INTERRUPTED_REASON = "Download stopped when Kima restarted";
/** How long a download may run before it counts as stuck, here and in the admin's stale cleanup. */
const STALLED_AFTER_MS = 2 * 60 * 60 * 1000;
/** Why `failStalled` failed a job. */
const STALLED_REASON = `Download took over ${STALLED_AFTER_MS / 3_600_000} hours`;

// Fails the jobs with the reason, ending it with what the person can do next: try again, or search again for a manual
// download that kept no peer file to retry. Each write also holds `still` (what the select asked), so a job that
// moved on since it was read (started again, resumed, taken over by Lidarr) is left running.
async function failWithNextStep(jobs: JobRow[], reason: string, still: Prisma.Sql) {
    const keptNoPeerFile = (job: (typeof jobs)[number]) => job.type === MANUAL_SOULSEEK_TYPE && !manualFileOf(job);
    const failStill = (which: JobRow[], next: string) =>
        failMerging(which, `${reason} - ${next}`, {}, Prisma.sql`AND ${still}`);
    return [
        ...(await failStill(jobs.filter((job) => !keptNoPeerFile(job)), "try again")),
        ...(await failStill(jobs.filter(keptNoPeerFile), SEARCH_AGAIN)),
    ];
}

// A job whose work runs in this process (a Soulseek download or a song retry): Lidarr neither holds it (no Lidarr
// album or download) nor is waited on for it (held for Lidarr).
const IN_PROCESS = Prisma.sql`"lidarrAlbumId" IS NULL AND "lidarrRef" IS NULL AND NOT ${HELD_FOR_LIDARR}`;

// A job `resume` claimed whose `start` has not yet written its Lidarr download: no longer held, still pending, with
// the album or download the hold kept. Only a start in the stopped process was about to take it over.
const RESUME_CLAIMED = Prisma.sql`status = 'pending' AND ("lidarrAlbumId" IS NOT NULL OR "lidarrRef" IS NOT NULL)
    AND NOT ${HELD_FOR_LIDARR} AND metadata ? 'pendingSince'`;

// Run once at start, before anything can open a job: fails every active in-process job, and every job a resume
// claimed for a start that never came, whose work ran in the process that stopped, so the person is told and the
// album or song can be tried again. Returns the jobs it failed.
export const failInterrupted = () => failInProcessJobs(Prisma.sql`true`);

/** When this process started, taken as its jobs' clock: work begun before it ran in a process that has stopped. */
export const PROCESS_STARTED_AT = new Date();

// Run each cycle, for the start sweep that failed: fails every active in-process job begun (started, else opened)
// before this process started, which no process is running. A job this process began, took over from Lidarr (it
// records a start then) or resumed from a hold (`pendingSince`) is left, as is any other job Lidarr holds. A claimed
// resume owes the stop of what it held, as `failInterrupted`'s does. Returns the jobs it failed.
export const failLeftBehind = () =>
    failInProcessJobs(Prisma.sql`coalesce("startedAt", "createdAt") < ${PROCESS_STARTED_AT}
        AND NOT coalesce(metadata->>'pendingSince' >= ${PROCESS_STARTED_AT.toISOString()}::text, false)`);

async function failInProcessJobs(which: Prisma.Sql): Promise<SettledJob[]> {
    const still = Prisma.sql`${IN_PROCESS} AND ${which}`;
    const orphans = await prisma.$queryRaw<JobRow[]>`
        SELECT id, type, metadata FROM "DownloadJob"
        WHERE status = ANY(${ACTIVE_STATUSES}::text[]) AND ${still}
    `;
    const claimed = await prisma.$queryRaw<JobRow[]>`
        SELECT id, type, metadata FROM "DownloadJob" WHERE ${RESUME_CLAIMED} AND ${which}
    `;
    const reason = `${INTERRUPTED_REASON} - try again`;
    return [
        ...(await failWithNextStep(orphans, INTERRUPTED_REASON, still)),
        ...(await failAndStop(claimed, reason, { reason, remove: false }, {}, Prisma.sql`AND ${RESUME_CLAIMED} AND ${which}`)),
    ];
}

// A job running for over `STALLED_AFTER_MS` since it started (or opened, with no start recorded).
const startedBeforeStallCutoff = () => Prisma.sql`coalesce("startedAt", "createdAt") < ${new Date(Date.now() - STALLED_AFTER_MS)}`;

// Fails every in-process job processing past the stall cutoff (`startedBeforeStallCutoff`): its download is stuck,
// and work registered through `onStopped` stops it. Run by reconciliation. Returns the jobs it failed.
export async function failStalled(): Promise<SettledJob[]> {
    const still = Prisma.sql`status = 'processing' AND ${IN_PROCESS} AND ${startedBeforeStallCutoff()}`;
    const stalled = await prisma.$queryRaw<JobRow[]>`SELECT id, type, metadata FROM "DownloadJob" WHERE ${still}`;
    const settled = await failWithNextStep(stalled, STALLED_REASON, still);
    tellListeners(stopListeners, settled, "stall");
    return settled;
}

/** Why `failNeverStarted` failed a job. */
const NEVER_STARTED_REASON = "Download never started - timed out";

// Fails every pending job whose wait began over `timeoutMs` ago (its `pendingSince` when it was resumed, else when it
// opened), unless held for Lidarr or a manual Soulseek download waiting its turn. One holding a Lidarr album owes its
// stop, for the stuck-work check to run. Each write holds the rule it selected by, so a job that was resumed, held,
// started or taken over since it was read is left. Run by reconciliation. Returns the jobs it failed.
export async function failNeverStarted(timeoutMs: number): Promise<SettledJob[]> {
    const cutoff = new Date(Date.now() - timeoutMs);
    const waited = Prisma.sql`status = 'pending' AND NOT ${HELD_FOR_LIDARR} AND type <> ${MANUAL_SOULSEEK_TYPE}
        AND (CASE WHEN nullif(metadata->>'pendingSince', '') IS NOT NULL
            THEN metadata->>'pendingSince' < ${cutoff.toISOString()}::text ELSE "createdAt" < ${cutoff} END)`;
    const holdsNothing = Prisma.sql`"lidarrAlbumId" IS NULL AND "lidarrRef" IS NULL`;
    const waiting = await prisma.$queryRaw<(JobRef & { holdsNothing: boolean })[]>`
        SELECT id, ${holdsNothing} AS "holdsNothing" FROM "DownloadJob" WHERE ${waited}
    `;
    const failed = await failMerging(
        waiting.filter((job) => job.holdsNothing), NEVER_STARTED_REASON, {}, Prisma.sql`AND ${waited} AND ${holdsNothing}`
    );
    const stopped = await failAndStop(
        waiting.filter((job) => !job.holdsNothing), NEVER_STARTED_REASON, { reason: NEVER_STARTED_REASON, remove: false },
        {}, Prisma.sql`AND ${waited} AND NOT (${holdsNothing})`
    );
    return [...failed, ...stopped];
}

/** What a cancel needs to know of a job to let Lidarr go of its download and album. Metadata when the caller has
 * it: a settled job can still owe a stop from the outage that outlasted it. */
export type CancellableJob = JobRef & {
    status: string; lidarrRef: string | null; lidarrAlbumId: number | null; targetMbid: string | null;
    metadata?: Prisma.JsonValue;
};

/** The shape the stop moves take their rows in: a `CancellableJob` with the metadata read, so a stop the row
 * already owes is visible to the ask. A `select` that leaves `metadata` out fails to fill this at the call;
 * `CANCELLABLE_COLUMNS` is the raw shape that carries it, kept honest by the held-row tests. */
export type StoppableJob = CancellableJob & { metadata: Prisma.JsonValue };

/** A row in the shape the stop moves take: what it takes to let Lidarr go, and the metadata to see an owed stop. */
const CANCELLABLE_COLUMNS = Prisma.sql`id, status, "lidarrRef", "lidarrAlbumId", "targetMbid", metadata`;

// The active jobs the admin's stale cleanup stops: on `failStalled`'s clock, but pending or processing, Lidarr's jobs
// included. A manual Soulseek download waiting its turn is never stale.
export function findStale(): Promise<StoppableJob[]> {
    return prisma.$queryRaw<StoppableJob[]>`
        SELECT ${CANCELLABLE_COLUMNS} FROM "DownloadJob"
        WHERE status = ANY(${ACTIVE_STATUSES}::text[]) AND ${startedBeforeStallCutoff()}
          AND NOT (status = 'pending' AND type = ${MANUAL_SOULSEEK_TYPE})
    `;
}

/** The active jobs of these Discover weeks, in the shape `stopAtLidarr` takes. */
export function findActiveInWeeks(batchIds: string[]): Promise<StoppableJob[]> {
    return prisma.downloadJob.findMany({
        where: { discoveryBatchId: { in: batchIds }, status: { in: ACTIVE_STATUSES } },
        select: { id: true, status: true, lidarrRef: true, lidarrAlbumId: true, targetMbid: true, metadata: true },
    });
}

/** The rows that owe a stop at Lidarr, active or settled, in the shape `stopAtLidarr` takes. */
export function findOwingStop(): Promise<StoppableJob[]> {
    return prisma.$queryRaw<StoppableJob[]>`
        SELECT ${CANCELLABLE_COLUMNS} FROM "DownloadJob" WHERE ${OWES_STOP}
    `;
}

/** What a Discover download that still holds its album says of that album and artist. */
export interface DiscoverHold {
    userId: string;
    status: string;
    lidarrAlbumId: number | null;
    targetMbid: string | null;
    artistMbid: string | null;
    metadata: Prisma.JsonValue;
}

/**
 * The Discover downloads that still hold their album and artist: of a week still running, still active after their
 * week ended, or settled but owing a stop at Lidarr, which then still holds the album.
 */
export function findHoldingDiscoverAlbums(): Promise<DiscoverHold[]> {
    return prisma.$queryRaw`
        SELECT "userId", status, "lidarrAlbumId", "targetMbid", "artistMbid", metadata FROM "DownloadJob"
        WHERE "discoveryBatchId" IS NOT NULL AND (
            "discoveryBatchId" IN (SELECT id FROM "DiscoveryBatch" WHERE status = ANY(${RUNNING_BATCH_STATUSES}::text[]))
            OR ${HOLDS_ALBUM}
        )
    `;
}

/**
 * How many active jobs matching `where`, other than `except`, still want Lidarr's album or download: a job Soulseek is
 * downloading does not.
 */
export async function countStillWanted(where: Prisma.DownloadJobWhereInput, except: string[] = []): Promise<number> {
    const active = await prisma.downloadJob.findMany({
        where: { ...where, status: { in: ACTIVE_STATUSES }, id: { notIn: except } },
        select: { metadata: true },
    });
    return active.filter((j) => !isCarriedBySoulseek(j)).length;
}

/** Retention: deletes settled jobs that settled before `cutoff`, except one still owing a stop at Lidarr. */
export function deleteSettledBefore(cutoff: Date): Promise<number> {
    return prisma.$executeRaw`
        DELETE FROM "DownloadJob"
        WHERE status = ANY(${SETTLED_STATUSES}::text[]) AND "completedAt" < ${cutoff} AND NOT ${OWES_STOP}
    `;
}

/**
 * Retention: deletes completed Discover weeks that completed before `cutoff`, keeping one whose job still holds its
 * album, which needs its week to count (`findHoldingDiscoverAlbums`). A job settled since `cutoff` keeps it too: a stop
 * marks a row it read active once Lidarr answers. That needs seconds; keeping such a week a while longer costs nothing.
 */
export function deleteIdleWeeksBefore(cutoff: Date): Promise<number> {
    return prisma.$executeRaw`
        DELETE FROM "DiscoveryBatch" b
        WHERE b.status = 'completed' AND b."completedAt" < ${cutoff} AND NOT EXISTS (
            SELECT 1 FROM "DownloadJob" WHERE "discoveryBatchId" = b.id
            AND (${HOLDS_ALBUM} OR "completedAt" >= ${cutoff})
        )
    `;
}

/**
 * `remove` for settled rows a clear no longer needs, except one owing a stop at Lidarr: Lidarr still holds its album,
 * and the row is how the stuck-work check runs the stop. A mark landing after the hide keeps the row, hidden.
 */
export function removeUnlessOwingStop(jobs: JobRef[]): Promise<number> {
    return remove(jobs, { unlessOwingStop: true });
}

type RemoveOptions = {
    /** The cancel, hide and delete each skip a row owing a stop, in one statement. */
    unlessOwingStop?: boolean;
    /** For a stop paying a person's owed remove: the hide skips a row no longer owing it (a re-ask took it back,
     * `revokeStopOwed`), which stays cancelled. A hidden row is deleted whatever its mark is by then. */
    whileRemoveOwed?: boolean;
};

// Removes jobs for good: running ones are cancelled first (`cancel`'s move, which tells their batch or import), then
// the rows go off the person's list at once and are deleted, a row in a batch or import in that lane after the checks
// queued there have read it; the caller does not wait. Returns how many rows it took off the list. The caller stops
// the Lidarr side first.
export async function remove(jobs: JobRef[], { unlessOwingStop = false, whileRemoveOwed = false }: RemoveOptions = {}): Promise<number> {
    const ids = jobs.map((job) => job.id);
    if (ids.length === 0) return 0;
    const free = unlessOwingStop ? Prisma.sql`NOT ${OWES_STOP}` : Prisma.sql`true`;
    const owed = whileRemoveOwed ? Prisma.sql`AND ${OWES_REMOVE}` : Prisma.empty;
    await cancelWhere(jobs, CANCELLED_BY_USER, {}, Prisma.sql`AND ${free}`);
    const deleteFree = (rowIds: string[]) => prisma.$executeRaw`
        DELETE FROM "DownloadJob" WHERE id = ANY(${rowIds}::text[]) AND ${free}
    `;
    const rows = await prisma.$queryRaw<{ id: string; discoveryBatchId: string | null; metadata: Prisma.JsonValue }[]>`
        UPDATE "DownloadJob" SET cleared = true, "updatedAt" = now()
        WHERE id = ANY(${ids}::text[]) AND ${free} ${owed}
        RETURNING id, "discoveryBatchId", metadata
    `;

    const deleteAtOnce: string[] = [];
    const deletionsInLanes: Promise<void>[] = [];
    for (const row of rows) {
        const importId = (row.metadata as { spotifyImportJobId?: string } | null)?.spotifyImportJobId;
        const lanes = [row.discoveryBatchId && ownerLane("discoverBatch", row.discoveryBatchId), importId && ownerLane("import", importId)].filter(
            (key): key is string => !!key
        );
        if (lanes.length === 0) {
            deleteAtOnce.push(row.id);
            continue;
        }
        const deleteRow = async () => {
            try {
                await deleteFree([row.id]);
            } catch (error) {
                logger.error(`Could not delete download job ${row.id} after its checks:`, error);
            }
        };
        // A job in both a batch and an import waits for both lanes: reduceRight nests the first lane outermost.
        deletionsInLanes.push(lanes.reduceRight<() => Promise<void>>((task, key) => () => inLane(key, task), deleteRow)());
    }
    if (deletionsInLanes.length > 0) {
        const run = Promise.all(deletionsInLanes).then(() => undefined);
        inFlight.add(run);
        void run.finally(() => inFlight.delete(run));
    }
    if (deleteAtOnce.length > 0) await deleteFree(deleteAtOnce);
    return rows.length;
}

/**
 * What a finished stretch of a job leaves on it: a failure, Lidarr's give-up, each source's tries and holder, a search,
 * last release, owed stop and resume mark (`pendingSince`). A replacement carries none, so it starts afresh and an
 * owed stop is revoked. `searchedFor` stays: with `previousDownloadIds` it keeps a replayed release from searching.
 */
export const FAILURE_MARKS = [
    "notificationSent", "failedAt", "cancelled", "parked", "lidarrGaveUp", "soulseekAttempts", "lidarrAttempts", "currentSource",
    "statusText", "stopOwed", "searchCheckFailing", "searchCommandId", "searchStartedAt", "searchFinishedAt", "releasesExhausted",
    "pendingSince",
] as const;

/**
 * A job's metadata without the marks a fresh start clears: what a retry's replacement or a copy of the job starts
 * from. A copy is a new job, so it carries no week claim either (`claimWeekPending`).
 */
export function withoutFailureMarks(metadata: unknown): Record<string, unknown> {
    const kept: Record<string, unknown> =
        metadata && typeof metadata === "object" && !Array.isArray(metadata) ? { ...(metadata as Record<string, unknown>) } : {};
    for (const mark of FAILURE_MARKS) delete kept[mark];
    delete kept[WEEK_CLAIM];
    return kept;
}

type Outcome = "complete" | "failed" | "cancel" | "parked";

/** Tells the user of each settled job, then each batch and import that owns any of them, once. */
async function tell(settled: SettledJob[], outcome: Outcome, error?: string): Promise<void> {
    const batches = new Set<string>();
    const imports = new Set<string>();
    for (const job of settled) {
        eventBus.emit(
            outcome === "complete"
                ? { type: "download:complete", userId: job.userId, payload: { jobId: job.id, subject: job.subject } }
                : { type: "download:failed", userId: job.userId, payload: { jobId: job.id, subject: job.subject, error } }
        );
        await tellUser(job, outcome, error);
        if (job.discoveryBatchId) batches.add(job.discoveryBatchId);
        const importId = metadataOf(job).spotifyImportJobId;
        if (typeof importId === "string" && importId) imports.add(importId);
        if (outcome === "complete") await yieldToEventLoop();
    }

    if (batches.size > 0 || imports.size > 0) tellBatchesAndImports(batches, imports);
}

/**
 * The moves that tell and the batch and import checks they started, still running. A move that tells must run
 * inside `moving`, or `whenIdle` cannot see it.
 */
const inFlight = new Set<Promise<void>>();

// Runs a move that ends or parks jobs and holds it in `inFlight` until it answers, so `whenIdle` also waits for a
// move that has written its rows but not yet told anyone. The checks it starts join `inFlight` before it answers, so
// the set is never empty between.
async function moving<T>(move: () => Promise<T>): Promise<T> {
    const run = move();
    const held = run.then(() => undefined, () => undefined);
    inFlight.add(held);
    void held.finally(() => inFlight.delete(held));
    return run;
}

/**
 * Resolves when every move and every batch and import check it started has ended, or after `timeoutMs` when one is
 * given. For tests and for shutdown (before the database closes).
 */
export async function whenIdle(timeoutMs?: number): Promise<void> {
    await whenDrained(inFlight, timeoutMs);
}

/** What a job can belong to, and is told of when the job settles: a Discover batch, or a playlist import. */
export type JobOwner = "discoverBatch" | "import";

/** Each owner kind's completion check, registered by the module that owns it (see `owners.ts`). */
const ownerChecks = new Map<JobOwner, (ownerId: string) => Promise<void>>();

/**
 * Registers the check an owner of this kind runs when one of its jobs settles, in place of any earlier one. This
 * module imports no owner: each is reached only through the check it registered. Returns a remover.
 */
export function onOwnerSettled(owner: JobOwner, check: (ownerId: string) => Promise<void>): () => void {
    ownerChecks.set(owner, check);
    return () => {
        if (ownerChecks.get(owner) === check) ownerChecks.delete(owner);
    };
}

const OWNER_NAMES: Record<JobOwner, string> = { discoverBatch: "batch", import: "import" };

/**
 * The lane an owner's checks run in; a delete of its jobs queues in the same lane, behind any check that reads them.
 */
function ownerLane(owner: JobOwner, ownerId: string): string {
    return `${OWNER_NAMES[owner]}:${ownerId}`;
}

/**
 * Runs the owner's check in its lane. A check that throws, or one never registered, is logged: the job has settled. A
 * sweep that finds an owner still waiting on settled jobs calls it again, since a check that threw is not retried here.
 */
export function tellOwner(owner: JobOwner, ownerId: string): Promise<void> {
    const name = OWNER_NAMES[owner];
    return inLane(ownerLane(owner, ownerId), async () => {
        const check = ownerChecks.get(owner);
        if (!check) {
            logger.error(`No check is registered for a ${name}, so ${name} ${ownerId} was not told of a settled download`);
            return;
        }
        try {
            await check(ownerId);
        } catch (checkError) {
            logger.error(`Failed to tell ${name} ${ownerId} of a settled download:`, checkError);
        }
    });
}

/**
 * Starts the batch and import completion checks and returns. A check can run a scan and wait on a queue for a minute,
 * which a user cancelling a download must not wait for.
 */
function tellBatchesAndImports(batches: Set<string>, imports: Set<string>): void {
    const tasks: Promise<void>[] = [];
    for (const batchId of batches) tasks.push(tellOwner("discoverBatch", batchId));
    for (const importId of imports) tasks.push(tellOwner("import", importId));
    const run = Promise.all(tasks).then(() => undefined);
    inFlight.add(run);
    void run.finally(() => inFlight.delete(run));
}

/** The latest check queued for each batch or import. */
const lanes = new Map<string, Promise<void>>();

/**
 * Runs checks of one batch or import one after another: jobs settle together, and two checks of one batch at once
 * would both move it on. A task must not throw.
 */
function inLane(key: string, task: () => Promise<void>): Promise<void> {
    const next = (lanes.get(key) ?? Promise.resolve()).then(task);
    lanes.set(key, next);
    void next.finally(() => {
        if (lanes.get(key) === next) lanes.delete(key);
    });
    return next;
}

// One tray row per album, when the notification policy says the user needs it. A complete's row links to the local
// album or artist the job's MBIDs name. A complete or failed job claims `notificationSent` first, in one conditional
// write, and tells only if it won, so two settlers tell once. A claim whose tray row could not be made is given back.
// A parked job's claim is its parking.
async function tellUser(job: SettledJob, outcome: Outcome, error?: string): Promise<void> {
    let claimed = false;
    try {
        const decision = await notificationPolicyService.evaluateNotification(job, outcome);
        if (!decision.shouldNotify) {
            logger.debug(`   Suppressing ${outcome} notification: ${decision.reason}`);
            return;
        }
        if (outcome === "parked") {
            await notificationService.notifyDownloadWaiting(job.userId, job.subject, error ?? "");
            return;
        }
        claimed = await claimNotification(job.id);
        if (!claimed) {
            logger.debug(`   Another settler already told the user of job ${job.id}`);
            return;
        }
        if (outcome === "complete") {
            // The links name what the library holds under the job's MBIDs now. A just-imported album or artist
            // gets its row from the scan that runs after this notice, so that row stays unlinked.
            const [albumId, artistId] = await Promise.all([
                libraryAlbumId(job.targetMbid),
                libraryArtistId(job.artistMbid),
            ]);
            await notificationService.notifyDownloadComplete(job.userId, job.subject, albumId, artistId);
        } else {
            await notificationService.notifyDownloadFailed(job.userId, job.subject, error);
        }
    } catch (notifError) {
        logger.error(`Failed to evaluate/send ${outcome} notification:`, notifError);
        if (claimed) await mergeMetadata(job.id, { notificationSent: null }).catch(() => undefined);
    }
}

/** The library album whose release-group MBID is `rgMbid`, for a tray link; none when no album holds it. */
async function libraryAlbumId(rgMbid: string | null): Promise<string | undefined> {
    if (!rgMbid) return undefined;
    return (await prisma.album.findUnique({ where: { rgMbid }, select: { id: true } }))?.id;
}

/** The library artist whose MusicBrainz id is `mbid`, for a tray link; none when no artist holds it. */
async function libraryArtistId(mbid: string | null): Promise<string | undefined> {
    if (!mbid) return undefined;
    return (await prisma.artist.findUnique({ where: { mbid }, select: { id: true } }))?.id;
}

/** Marks the job as told, if no one has. True for the one caller that did. */
async function claimNotification(id: string): Promise<boolean> {
    const won = await prisma.$queryRaw<{ id: string }[]>`
        UPDATE "DownloadJob"
        SET metadata = ${mergedMetadata({ notificationSent: true })}
        WHERE id = ${id} AND coalesce(metadata->>'notificationSent', '') <> 'true'
        RETURNING id
    `;
    return won.length > 0;
}
