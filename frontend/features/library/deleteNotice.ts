import { notify } from "@/lib/notify";
import { plural } from "@/lib/format";

/**
 * A delete that went through but left files on disk (unreadable or busy): the library no longer lists them, and the
 * next scan would bring them back until they are removed by hand. Says nothing when every file went.
 */
export function tellFilesNotRemoved(filesNotRemoved: number | undefined, what: string) {
    if (!filesNotRemoved) return;
    notify.error(`${what} deleted, but ${plural(filesNotRemoved, "file")} could not be removed from disk`, {
        message: "the library no longer lists them; remove them by hand or a scan will find them again",
        groupKey: "delete-files-left",
    });
}
