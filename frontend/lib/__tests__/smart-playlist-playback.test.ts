/**
 * Gathering a smart playlist's result for playback: playback starts from any song of the whole result, so every song
 * is gathered, page by page, with no hidden cap cutting the queue short. A result that moves while it is gathered is
 * refused loudly, never handed back as a partial or doubled queue.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const getSmartPlaylistItems = vi.fn();

vi.mock("@/lib/api", () => ({
    api: {
        getSmartPlaylistItems: (...a: unknown[]) => getSmartPlaylistItems(...a),
    },
}));

import { fetchSmartPlaylistResult } from "@/features/smart-playlists/playback";

const track = (n: number) => ({
    id: `t${n}`,
    title: `Song ${n}`,
    displayTitle: null,
    duration: 200,
    album: { id: "al1", title: "Album", coverArt: null, artist: { id: "a1", name: "Band" } },
});

/** One request's page of the result, as the items route answers it. */
function page(tracks: ReturnType<typeof track>[], opts: { offset: number; limit: number }) {
    return {
        tracks: tracks.slice(opts.offset, opts.offset + opts.limit),
        total: tracks.length,
        offset: opts.offset,
        limit: opts.limit,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe("fetchSmartPlaylistResult", () => {
    it("gathers every song of the result, past the old 5000 cap", async () => {
        const tracks = Array.from({ length: 5100 }, (_, i) => track(i));
        const offsets: number[] = [];
        getSmartPlaylistItems.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) => {
            offsets.push(opts.offset);
            return page(tracks, opts);
        });

        const result = await fetchSmartPlaylistResult("sp1");
        expect(result).toHaveLength(5100);
        expect(result[5099].id).toBe("t5099");
        // Pages of 500 walk the whole result, the last one starting at 5000.
        expect(offsets).toEqual([0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000]);
    });

    it("refuses a partial queue when pages run out before the total", async () => {
        getSmartPlaylistItems.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) =>
            opts.offset === 0
                ? { ...page([track(0)], opts), total: 9 }
                : { ...page([], opts), total: 9 },
        );

        // Whatever was gathered is not handed back as if it were the whole result.
        await expect(fetchSmartPlaylistResult("sp1")).rejects.toThrow();
    });

    it("refuses a result that moves while it is gathered", async () => {
        // A listen re-orders the result between two pages: the totals no longer agree.
        getSmartPlaylistItems.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) =>
            opts.offset === 0
                ? { ...page([track(0), track(1)], opts), total: 3 }
                : { ...page([track(1), track(2)], opts), total: 2 },
        );

        await expect(fetchSmartPlaylistResult("sp1")).rejects.toThrow();
    });
});
