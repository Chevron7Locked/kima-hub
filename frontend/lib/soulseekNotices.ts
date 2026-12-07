import type { NothingFetched } from "@/lib/api";
import { notify } from "@/lib/notify";

/**
 * Tells the person in the tray why a Soulseek download or retry fetched nothing, one row per `key`. Answers whether it
 * told them, so the caller goes on only for a download that started.
 */
export function noticeNothingFetched(reply: NothingFetched, subject: string, key: string): boolean {
    if (reply.alreadyInLibrary) {
        notify.info("already in your library", { message: subject, groupKey: `already-in-library:${key}` });
    } else if (reply.alreadyQueued) {
        notify.info("already queued by another user", { message: subject, groupKey: `already-queued:${key}` });
    } else {
        return false;
    }
    return true;
}

/** The reply to a manual Soulseek start when too many downloads are already waiting: 429 with this error (backend
 * routes/soulseek.ts). */
export function soulseekLineFull(err: unknown): boolean {
    const { status, data } = (err ?? {}) as { status?: unknown; data?: { error?: unknown } };
    return status === 429 && data?.error === "too many downloads waiting; try again when some finish";
}

/** One tray row, however many files met the full line. */
export function noticeLineFull(notStarted: number): void {
    const files = notStarted === 1 ? "file was" : "files were";
    notify.error("soulseek line is full", {
        message: `${notStarted} ${files} not started; try again when some downloads finish`,
        groupKey: "soulseek-line-full",
    });
}
