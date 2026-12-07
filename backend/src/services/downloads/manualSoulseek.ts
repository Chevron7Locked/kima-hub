/**
 * A person's manual download of one Soulseek peer's file, from request to settled job. `requestManualDownload`
 * answers the person's job already running for that file's place, `queuedByOther` when another person's download
 * writes that place, `full` when too many wait, `inLibrary` when a playable library song has that place, or opens a
 * pending job and queues it. Any other file there (stray, or a corrupt song's) is replaced. The file lands in the
 * music folder under its artist and album, taking folders and a file already there whose names differ only in case
 * or Unicode form (`placeInMusicFolder`); one download at a time writes a place, matched the same way.
 * The job keeps the peer file and those folders (`downloadJobs.ManualFile`), so `retryManualDownload` runs a failed
 * one again: answered and capped as a fresh request is, made through the job module's retry move.
 * Downloads run `soulseekConcurrentDownloads` at a time (4 with no settings stored); a saved change applies at once.
 * The job reads processing once its download starts and ends completed (file on disk, scan asked for) or failed.
 * A cancel, remove or stall stops the download: a waiting one never starts, a running one ends and leaves no file
 * of its own.
 */

import { createHash, randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import PQueue from "p-queue";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { failureReason } from "./failureReason";
import { placeInMusicFolder, placeKey } from "../../utils/musicFolderPath";
import { PLAYABLE_SONG } from "../../utils/playableSong";
import {
    getSystemSettings,
    onSystemSettingsChange,
    SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT,
} from "../../utils/systemSettings";
import { soulseekService, type FileIdentity } from "../soulseek";
import * as downloadJobs from "./jobs";

type PeerFile = Parameters<typeof soulseekService.downloadTrack>[0];

export type ManualDownloadRequest = {
    userId: string;
    /** The job's title in Activity: "Artist - Title". */
    subject: string;
    peerFile: PeerFile;
    /** The folders inside the music folder the file lands in, under its own name. */
    artist: string;
    album: string;
};

export type ManualDownloadOutcome =
    | { kind: "started"; jobId: string }
    | { kind: "alreadyRunning"; jobId: string }
    | { kind: "full" }
    /** Another person's download already writes the file's place: nothing more is downloaded. */
    | { kind: "queuedByOther" }
    /** A playable library song already has the file's place: nothing is downloaded. */
    | { kind: "inLibrary" };

/** A retry's outcome: as a request's, or `alreadyRetried` when another retry took the failed job first. */
export type ManualRetryOutcome = ManualDownloadOutcome | { kind: "alreadyRetried" };

const queue = new PQueue({ concurrency: SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT });
let concurrencyReads = 0;

/** Sets the queue from the stored setting. Of reads that overlap, only the last one begun is applied. */
async function followConcurrencySetting() {
    const thisRead = ++concurrencyReads;
    const settings = await getSystemSettings();
    const concurrency = settings?.soulseekConcurrentDownloads ?? SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT;
    if (thisRead === concurrencyReads) queue.concurrency = concurrency;
}
onSystemSettingsChange("manual soulseek downloads", ["soulseekConcurrentDownloads"], followConcurrencySetting);

/** Past this many waiting their turn, a new manual download is refused until some finish. */
const MAX_WAITING_DOWNLOADS = 200;
/** What a person is told when a manual download is refused because the line is full. */
export const MANUAL_LINE_FULL = "too many downloads waiting; try again when some finish";

/** The one download writing a place in the music folder, from its request until it ends or is stopped. */
type Transfer = {
    destPath: string;
    /** `destPath` folded by `placeKey`: its key in `transfers`. */
    place: string;
    file: downloadJobs.ManualFile;
    userId: string;
    /** Settles with the job once it is opened, or null when it was not. */
    opened: Promise<downloadJobs.JobRef | null>;
    stop: AbortController;
    /** Waiting its turn, downloading, or settling its job once its download has returned. */
    phase: "waiting" | "running" | "ending";
    /** Settles once the transfer has left `transfers`. */
    done: Promise<void>;
    markDone: () => void;
};

/** Each place's transfer. A started one stays until it ends, stopped or not, so a place never has two writers. */
const transfers = new Map<string, Transfer>();
/** The transfer each job runs. */
const transferOfJob = new Map<string, Transfer>();
/** The transfers waiting their turn, counted against the cap from their request. */
const waiting = new Set<Transfer>();

downloadJobs.onStopped((jobs) => {
    for (const job of jobs) {
        const transfer = transferOfJob.get(job.id);
        if (transfer) stopTransfer(transfer);
    }
});

/** Stops the transfer. One not yet started leaves at once; a started one when it ends. */
function stopTransfer(transfer: Transfer) {
    transfer.stop.abort();
    waiting.delete(transfer);
    if (transfer.phase === "waiting") releasePlace(transfer);
}

/** Takes the transfer off its place, if it still holds it, and wakes whoever waits for the place. */
function releasePlace(transfer: Transfer) {
    if (transfers.get(transfer.place) === transfer) transfers.delete(transfer.place);
    transfer.markDone();
}

/** The job key of a person's download to one place: the person has one running download of it at a time. */
function keyOf(userId: string, destPath: string) {
    const place = createHash("sha256").update(placeKey(destPath)).digest("hex");
    return { userId, type: downloadJobs.MANUAL_SOULSEEK_TYPE, targetMbid: `soulseek:${place}` };
}

/** Whether a file (not a folder) is at `place`, a link followed. */
const isFileAt = (place: string) => fs.promises.stat(place).then((stat) => stat.isFile(), () => false);

/** Whether a playable song has the place and its file is there. */
async function playableSongAt(destPath: string) {
    const filePath = path.relative(config.music.musicPath, destPath);
    return (await isFileAt(destPath)) && (await prisma.track.count({ where: { ...PLAYABLE_SONG, filePath } })) > 0;
}

type Claim =
    | { kind: "claimed"; transfer: Transfer; tellOpened: (job: downloadJobs.JobRef | null) => void }
    | { kind: "alreadyRunning"; jobId: string }
    | { kind: "queuedByOther" }
    | { kind: "full" }
    | { kind: "inLibrary" };

/** Whether the transfer still holds its place with a download to come or running, not stopped or ending. */
const isLive = (transfer: Transfer) =>
    transfers.get(transfer.place) === transfer && !transfer.stop.signal.aborted && transfer.phase !== "ending";

/** A live transfer's opened job and whether that job is still active; null once the transfer is not live. */
async function readLive(transfer: Transfer): Promise<{ job: downloadJobs.JobRef; active: boolean } | null> {
    const job = isLive(transfer) ? await transfer.opened : null;
    if (!job || !isLive(transfer)) return null;
    const active = await activeOrAssumed(job.id);
    return isLive(transfer) ? { job, active } : null;
}

/**
 * Takes `destPath` for the person, counted as waiting, unless the person's own download or another person's already
 * writes it, a library song has it, or `MAX_WAITING_DOWNLOADS` wait. A transfer still opening its job is
 * waited for, and one stopped, ending or whose job has settled is waited out.
 */
async function claim(userId: string, destPath: string, file: downloadJobs.ManualFile): Promise<Claim> {
    const place = placeKey(destPath);
    for (;;) {
        const running = transfers.get(place);
        if (running) {
            const live = await readLive(running);
            if (live?.active) {
                return running.userId === userId ? { kind: "alreadyRunning", jobId: live.job.id } : { kind: "queuedByOther" };
            }
            // A cancel is saved before its transfer is told, so a job already settled has its transfer stopped here.
            if (live) stopTransfer(running);
            await running.done;
            continue;
        }
        const inLibrary = await playableSongAt(destPath);
        if (transfers.has(place)) continue;
        if (inLibrary) return { kind: "inLibrary" };
        await followConcurrencySetting();
        if (transfers.has(place)) continue;
        // Checked and taken with no wait between, so requests arriving together each see the others' places.
        if (waiting.size >= MAX_WAITING_DOWNLOADS) return { kind: "full" };
        let tellOpened!: (job: downloadJobs.JobRef | null) => void;
        let markDone!: () => void;
        const transfer: Transfer = {
            destPath, place, file, userId, stop: new AbortController(), phase: "waiting",
            opened: new Promise((resolve) => (tellOpened = resolve)),
            done: new Promise((resolve) => (markDone = resolve)), markDone,
        };
        transfers.set(place, transfer);
        waiting.add(transfer);
        return { kind: "claimed", transfer, tellOpened };
    }
}

/**
 * Answers the person's running download to the same place (even when the line is full), else as `claim` does; when
 * the place is taken for the person, opens the job through `open` and queues its transfer. Throws, opening nothing,
 * when the file's place would fall outside the music folder.
 */
async function admit(
    key: ReturnType<typeof keyOf>,
    destPath: string,
    file: downloadJobs.ManualFile,
    open: () => Promise<{ created: downloadJobs.JobRef } | { running: downloadJobs.JobRef } | { alreadyRetried: true }>
): Promise<ManualRetryOutcome> {
    const already = await downloadJobs.findActive(key);
    if (already) return { kind: "alreadyRunning", jobId: already.id };
    const claimed = await claim(key.userId, destPath, file);
    if (claimed.kind !== "claimed") return claimed;
    const { transfer } = claimed;
    let job: downloadJobs.JobRef | null = null;
    try {
        const outcome = await open();
        if ("alreadyRetried" in outcome) return { kind: "alreadyRetried" };
        if ("running" in outcome) return { kind: "alreadyRunning", jobId: outcome.running.id };
        job = outcome.created;
        transferOfJob.set(job.id, transfer);
        queueTransfer(transfer, job);
        // A job stopped while it was being opened had no transfer for its stop to reach, so it is stopped here.
        if (!(await activeOrAssumed(job.id))) stopTransfer(transfer);
        return { kind: "started", jobId: job.id };
    } finally {
        // Told only once a stop during opening is known, so nobody waiting is answered with a stopped job.
        claimed.tellOpened(transfer.stop.signal.aborted ? null : job);
        if (!job) stopTransfer(transfer);
    }
}

/** A job whose state cannot be read is taken as active: it was just opened, and its transfer is queued. */
function activeOrAssumed(jobId: string) {
    return downloadJobs.stillActive(jobId).catch((error) => {
        logger.warn(`[Soulseek] Could not read manual download ${jobId}; leaving it queued:`, error);
        return true;
    });
}

/** Opens and queues the download; see `admit`. The job is pending until its turn comes. */
export async function requestManualDownload(request: ManualDownloadRequest): Promise<ManualDownloadOutcome> {
    const { userId, subject, peerFile, artist, album } = request;
    const file: downloadJobs.ManualFile = {
        username: peerFile.username, fullPath: peerFile.fullPath, filename: peerFile.filename, size: peerFile.size, artist, album,
    };
    const destPath = await destinationOf(file);
    const key = keyOf(userId, destPath);
    const outcome = await admit(key, destPath, file, () =>
        downloadJobs.createOnce({ ...key, subject, metadata: { manualFile: file } }));
    if (outcome.kind === "alreadyRetried") throw new Error("A new manual download has no failed job to retry");
    return outcome;
}

/**
 * Runs a failed manual download again from the peer file it kept, as `planRetry` read it: the same file to the same
 * place, in a new job with the failed one's metadata less its failure marks. Answered and capped as a request is;
 * the failed job leaves the list, unless the retry is refused (`full`) or another person's download is fetching the
 * file (`queuedByOther`), which may still fail.
 */
export async function retryManualDownload(
    failed: { id: string; userId: string; subject: string; metadata: unknown },
    file: downloadJobs.ManualFile
): Promise<ManualRetryOutcome> {
    const destPath = await destinationOf(file);
    const key = keyOf(failed.userId, destPath);
    const metadata = { ...downloadJobs.withoutFailureMarks(failed.metadata), manualFile: file };
    const outcome = await admit(key, destPath, file, async () => {
        // A manual download is opened in no Discover week (`keyOf` holds none), so its retry takes no week's lock.
        const made = await downloadJobs.retryOnce({ id: failed.id, userId: failed.userId, discoveryBatchId: null }, key, (tx) =>
            downloadJobs.create({ ...key, subject: failed.subject, metadata }, tx));
        // Only a job of a Discover week is refused, and this one has none.
        if ("refused" in made) throw new Error(made.refused);
        return "replacement" in made ? { created: made.replacement } : made;
    });
    // Answered before the retry move: the failed job still leaves the list, as `retryOnce` would.
    if (outcome.kind === "alreadyRunning" || outcome.kind === "inLibrary") {
        await downloadJobs.dismiss(failed.userId, failed.id);
    }
    return outcome;
}

/**
 * Run at start, after `downloadJobs.failInterrupted`, before any download: removes the partial files the manual
 * downloads it failed left in their folders. A job kept from before peer files were stored has no folder to clear.
 */
export async function removeInterruptedPartFiles(jobs: downloadJobs.SettledJob[]): Promise<void> {
    const folders = new Set<string>();
    for (const file of jobs.map(downloadJobs.manualFileOf)) {
        const place = file && await destinationOf(file).catch((err: Error) => {
            logger.warn(`[Soulseek] Could not find the folder of ${file.filename} to clear: ${err.message}`);
            return null;
        });
        if (place) folders.add(path.dirname(place));
    }
    for (const folder of folders) await soulseekService.removePartFilesIn(folder);
}

function destinationOf(file: downloadJobs.ManualFile): Promise<string> {
    return placeInMusicFolder(config.music.musicPath, file.artist, file.album, file.filename);
}

/** Queues the transfer; it waits its turn, then runs. */
function queueTransfer(transfer: Transfer, job: downloadJobs.JobRef) {
    void queue.add(async () => {
        waiting.delete(transfer);
        try {
            if (transfer.stop.signal.aborted) return;
            transfer.phase = "running";
            await runTransfer(transfer, job);
        } finally {
            transferOfJob.delete(job.id);
            releasePlace(transfer);
        }
    });
}

/**
 * Removes the file this transfer wrote. The file at its place is moved aside before it is checked, so one put there
 * meanwhile is never removed: another file is put back, or left aside, logged, when its place has been taken again.
 */
async function discardLanded(transfer: Transfer, landed: FileIdentity | undefined) {
    const { destPath } = transfer;
    if (!landed) return;
    const aside = `${destPath}.${randomUUID()}.aside`;
    const movedAside = await fs.promises.rename(destPath, aside).then(() => true, (error) => {
        if (error?.code !== "ENOENT") logger.warn(`[Soulseek] Could not move ${destPath} aside to remove it: ${error?.message}`);
        return false;
    });
    if (!movedAside) return;
    const there = await fs.promises.lstat(aside).catch(() => null);
    if (there && there.dev === landed.dev && there.ino === landed.ino) {
        logger.info(`[Soulseek] The download to ${destPath} was stopped as its file landed; removing it`);
        return removeAside(aside);
    }
    // A hard link puts it back only while the place is empty, so a file that has taken the place meanwhile stays.
    // Where the music folder has no hard links, a rename puts it back.
    try {
        await fs.promises.link(aside, destPath).then(() => removeAside(aside), (error) => {
            if (error?.code === "EEXIST") throw error;
            return fs.promises.rename(aside, destPath);
        });
    } catch (error) {
        logger.warn(`[Soulseek] The file at ${destPath} was not this download's and could not go back; ` +
            `left at ${aside}: ${(error as Error)?.message}`);
    }
}

async function removeAside(aside: string) {
    await fs.promises.rm(aside, { force: true }).catch((error) =>
        logger.warn(`[Soulseek] Could not remove ${aside}: ${error?.message}`));
}

/**
 * Downloads the file to its place and settles the job: completed once the file is on disk and a scan is asked for,
 * failed with the reason otherwise. A library song's file that reached the place first is kept, and the download's
 * own dropped. A download stopped while it ran keeps no file of its own and asks no scan.
 * Never throws.
 */
async function runTransfer(transfer: Transfer, job: downloadJobs.JobRef) {
    const { destPath, file } = transfer;
    const stop = transfer.stop.signal;
    const peerFile: PeerFile = {
        username: file.username, fullPath: file.fullPath, filename: file.filename, size: file.size, quality: "unknown", score: 0,
    };
    try {
        if (!(await downloadJobs.startInProcess(job.id)) || stop.aborted) return;
        const result = await soulseekService.downloadTrack(peerFile, destPath, 0, false, {
            signal: stop,
            keep: () => playableSongAt(destPath),
        });
        transfer.phase = "ending";
        if (!result.success) {
            await downloadJobs.fail([job], result.error || "Download failed");
            return;
        }
        if (!(await isFileAt(destPath))) {
            logger.error(`[Soulseek] Download reported success but file missing: ${destPath}`);
            await downloadJobs.fail([job], "File not written to disk");
            return;
        }
        // Checked with no wait before the scan is asked for, so a stopped download gets no scan.
        if (stop.aborted) return discardLanded(transfer, result.landed);
        const { requestScan } = await import("../../workers/scanRequest");
        // Asked for before the job reads completed, so nobody who sees it completed finds the scan still to come.
        // Keyed on the download job, so a repeat click finds the scan queued or running.
        await requestScan({ userId: transfer.userId, source: "soulseek-manual-download", downloadId: job.id })
            .catch((scanError) => logger.warn(`[Soulseek] Failed to queue library scan: ${scanError?.message}`));
        // A cancel that reached the job before it completed wins, and the file goes.
        if ((await downloadJobs.complete([job])).length === 0) await discardLanded(transfer, result.landed);
    } catch (error) {
        transfer.phase = "ending";
        logger.error(`[Soulseek] Download to ${destPath} failed:`, error);
        await downloadJobs.fail([job], failureReason(error, "Soulseek"))
            .catch((settleError) => logger.warn(`[Soulseek] Could not fail the download to ${destPath}:`, settleError));
    }
}
