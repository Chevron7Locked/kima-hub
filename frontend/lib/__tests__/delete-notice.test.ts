// A delete that left files behind tells the person once; a clean delete says nothing.
import { describe, it, expect, vi, beforeEach } from "vitest";

const error = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notify", () => ({ notify: { error } }));

import { tellFilesNotRemoved } from "@/features/library/deleteNotice";

beforeEach(() => error.mockClear());

describe("tellFilesNotRemoved", () => {
    it("says nothing when every file went, or the server sent no count", () => {
        tellFilesNotRemoved(0, "album");
        tellFilesNotRemoved(undefined, "album");
        expect(error).not.toHaveBeenCalled();
    });

    it("names what was deleted and how many files are left, in one grouped notice", () => {
        tellFilesNotRemoved(1, "track");
        tellFilesNotRemoved(3, "artist");

        expect(error).toHaveBeenNthCalledWith(
            1,
            "track deleted, but 1 file could not be removed from disk",
            expect.objectContaining({ groupKey: "delete-files-left" }),
        );
        expect(error).toHaveBeenNthCalledWith(
            2,
            "artist deleted, but 3 files could not be removed from disk",
            expect.objectContaining({ groupKey: "delete-files-left" }),
        );
    });
});
