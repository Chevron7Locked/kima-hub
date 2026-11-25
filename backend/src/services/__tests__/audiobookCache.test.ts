/**
 * syncAll refreshes `sortName` from `title` on both create and update, since
 * `GET /audiobooks` orders on it and titles can change upstream. getAudiobook answers from the stored book and
 * syncs it when it is missing, stale or has no sections.
 * Real database; Audiobookshelf is stubbed.
 */

jest.mock("../../utils/logger", () => ({
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../config", () => ({
    config: { music: { musicPath: "/music" } },
}));

jest.mock("../audiobookshelf", () => ({
    audiobookshelfService: { getAllAudiobooks: jest.fn(), getAudiobook: jest.fn() },
}));

import { audiobookCacheService } from "../audiobookCache";
import { audiobookshelfService } from "../audiobookshelf";
import { prisma } from "../../utils/db";

/** What Audiobookshelf's listing answers: the books, and whether every one of them was read. */
function listed(books: unknown[], complete = true) {
    (audiobookshelfService.getAllAudiobooks as jest.Mock).mockResolvedValue({ books, complete });
}

const P = "zz-audiobookCache-";

// The prune pass deletes every row not in the stub's list, so a file starts and ends with no audiobooks.
async function wipe() {
    await prisma.audiobook.deleteMany({});
}
beforeAll(wipe);
afterAll(wipe);

// No cover data on the fixture books below, so getFullCoverUrl/downloadCover
// are never reached -- only ensureCoverCacheDir needs stubbing.
beforeEach(async () => {
    await wipe();
    jest.spyOn(audiobookCacheService as any, "ensureCoverCacheDir").mockResolvedValue(false);
});

afterEach(() => jest.restoreAllMocks());

function minimalBook(id: string, title: string) {
    return {
        id,
        libraryId: "lib1",
        media: { metadata: { title, authorName: "Some Author" } },
    };
}

describe("syncAll -- sortName kept in sync with title", () => {
    it("sets sortName, article-stripped, when the book is first stored and when its title changes", async () => {
        listed([minimalBook(`${P}book-1`, "The Great Book")]);
        await audiobookCacheService.syncAll();
        expect(await prisma.audiobook.findUnique({ where: { id: `${P}book-1` } })).toMatchObject({
            title: "The Great Book",
            sortName: "great book",
        });

        listed([minimalBook(`${P}book-1`, "A Better Title")]);
        await audiobookCacheService.syncAll();
        expect(await prisma.audiobook.findUnique({ where: { id: `${P}book-1` } })).toMatchObject({
            title: "A Better Title",
            sortName: "better title",
        });
    });

    it("leaves a title with no leading article unchanged", async () => {
        listed([
            minimalBook(`${P}book-2`, "Dune"),
        ]);

        await audiobookCacheService.syncAll();

        expect((await prisma.audiobook.findUnique({ where: { id: `${P}book-2` } }))?.sortName).toBe("dune");
    });
});

describe("getAudiobook -- the stored book, synced when it needs it", () => {
    const id = `${P}detail`;
    const stored = (fields: Record<string, unknown> = {}) =>
        prisma.audiobook.create({
            data: {
                id,
                title: "Stored",
                sortName: "stored",
                audioUrl: "https://abs.invalid/x",
                sectionsJson: [{ index: 1, title: "Part 1", start: 0 }],
                ...fields,
            },
        });
    const upstream = () => ({
        ...minimalBook(id, "Upstream"),
        media: {
            metadata: { title: "Upstream" },
            duration: 100,
            tracks: [{ index: 1, startOffset: 0, duration: 100 }],
        },
    });

    beforeEach(() => {
        (audiobookshelfService.getAudiobook as jest.Mock).mockReset();
    });

    it("answers a fresh book with sections from the database without asking Audiobookshelf", async () => {
        await stored();

        expect((await audiobookCacheService.getAudiobook(id))?.title).toBe("Stored");
        expect(audiobookshelfService.getAudiobook).not.toHaveBeenCalled();
    });

    it.each([
        ["has no sections", { sectionsJson: undefined }],
        ["was synced over a week ago", { lastSyncedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) }],
    ])("syncs a book that %s", async (_why, fields) => {
        await stored(fields);
        (audiobookshelfService.getAudiobook as jest.Mock).mockResolvedValue(upstream());

        expect((await audiobookCacheService.getAudiobook(id))?.title).toBe("Upstream");
        expect(audiobookshelfService.getAudiobook).toHaveBeenCalledWith(id);
    });

    it("syncs a book it does not have", async () => {
        (audiobookshelfService.getAudiobook as jest.Mock).mockResolvedValue(upstream());

        expect((await audiobookCacheService.getAudiobook(id))?.title).toBe("Upstream");
    });

    it("keeps answering with a stale book when the sync fails, and throws when there is no book at all", async () => {
        (audiobookshelfService.getAudiobook as jest.Mock).mockRejectedValue(new Error("down"));
        await expect(audiobookCacheService.getAudiobook(id)).rejects.toThrow("sync failed: down");

        await stored({ sectionsJson: undefined });
        expect((await audiobookCacheService.getAudiobook(id))?.title).toBe("Stored");
    });
});
