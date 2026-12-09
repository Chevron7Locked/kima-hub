import { UnrecoverableError, type Job } from "bullmq";

/**
 * Whether a failed BullMQ job will not run again: its last try has failed (`attemptsMade` already counts the failed
 * try; no `attempts` means one try), or the failure is an `UnrecoverableError`, which BullMQ does not retry.
 */
export function failedForGood(job: Pick<Job, "attemptsMade" | "opts">, error: Error): boolean {
    return error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
}
