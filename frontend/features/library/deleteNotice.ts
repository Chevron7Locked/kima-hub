import { notify } from "@/lib/notify";

/**
 * A delete that went through but left files on disk (unreadable or busy): the library no longer lists them, and the
 * next scan would bring them back until they are removed by hand. Says nothing when every file went.
 */
export function tellFilesNotRemoved(filesNotRemoved: number | undefined, what: string) {
    if (!filesNotRemoved) return;
    const files = filesNotRemoved === 1 ? "1 file" : `${filesNotRemoved} files`;
    notify.error(`${what} deleted, but ${files} could not be removed from disk`, {
        message: "the library no longer lists them; remove them by hand or a scan will find them again",
        groupKey: "delete-files-left",
    });
}
