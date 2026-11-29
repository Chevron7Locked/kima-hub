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
