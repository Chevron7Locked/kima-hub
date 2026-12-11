/**
 * Smart playlists: owner-only CRUD, a preview of unsaved rules, and the evaluated items.
 *
 * A smart playlist holds rules (services/smartPlaylists/rules.ts), a sort and a limit, and nothing
 * else: its songs are whatever the owner's library and listening say at the moment of the read.
 * Every route is owner-only and every read binds the caller's user id down in the query
 * (services/smartPlaylists/evaluation.ts), so one person can never see another's playlist or
 * matches. There is no sharing in this version: no public read, no share link, and nothing here
 * touches Playlist, PlaylistItem or the playlist routes.
 *
 * The wire: a rule tree is { version: 1, root: <group> } of rules and nested groups (rules.ts). A
 * request's sortField, sortDir and limit may be absent or null: null sort parts take the default
 * (title, asc) and a null limit keeps every matching song, as does a limit left out. A stated limit
 * is a whole number of at least 1, up to the stored column's integer range, keeping that many songs
 * after filtering and sorting. The preview takes its rules, sort, limit, offset and page size in the
 * JSON body: its limit caps the result and its answer is one window of that result (page size rows
 * from the offset, 50 by default). The
 * items route takes offset and limit in the query, one page of the stored spec's result. Both
 * answer { tracks, total, offset, limit } where `total` is the whole evaluated result after the
 * spec's limit and `limit` is the page's size, so a window cut short is always visible in the
 * answer. Each track is the track row the playlists API sends. A song that stopped being playable
 * while its id was cached is dropped where the page is served, which is the playable-song rule
 * applied at the read.
 *
 * Answers, following utils/errors.ts: 400 invalid rules (the rule tree), 400 invalid request (the
 * rest of a body that did not parse), 401 unauthorized (the signed-in check in front of the
 * router), 403 access denied (someone else's smart playlist), 404 not found (no such smart
 * playlist).
 */

import { Prisma } from "@prisma/client";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { invalidRequest, refuseRequest } from "../utils/errors";
import { limitField, offsetField } from "./library/paging";
import { PLAYABLE_SONG } from "../utils/playableSong";
import { dropSegment } from "../services/smartPlaylists/cache";
import { evaluateCachedIds } from "../services/smartPlaylists/evaluation";
import {
    DEFAULT_SORT_DIR,
    DEFAULT_SORT_FIELD,
    MAX_LIMIT,
    MIN_LIMIT,
    RulesError,
    SORT_DIR_FROM_ENUM,
    SORT_DIR_TO_ENUM,
    SORT_DIR_VALUES,
    SORT_FIELD_FROM_ENUM,
    SORT_FIELD_TO_ENUM,
    SORT_FIELD_VALUES,
    validateRules,
    type SmartPlaylistSpec,
    type SortDirValue,
    type SortFieldValue,
} from "../services/smartPlaylists/rules";

const router = Router();

/** How many rows a preview draws of its result. The answer's total names the rest; the offset walks it. */
const PREVIEW_PAGE = 50;

/** Everything an answer carries of a smart playlist, named one by one. Not here on purpose: the owner's id. */
const smartPlaylistFields = {
    id: true,
    name: true,
    description: true,
    rules: true,
    sortField: true,
    sortDir: true,
    limit: true,
    createdAt: true,
    updatedAt: true,
} satisfies Prisma.SmartPlaylistSelect;

type SmartPlaylistRow = Prisma.SmartPlaylistGetPayload<{ select: typeof smartPlaylistFields }>;

/** A row read with `smartPlaylistFields`, written out field by field: the owner's id never leaves with it. */
function namedSmartPlaylist(row: SmartPlaylistRow) {
    return {
        id: row.id,
        name: row.name,
        description: row.description,
        rules: row.rules,
        sortField: SORT_FIELD_FROM_ENUM[row.sortField],
        sortDir: SORT_DIR_FROM_ENUM[row.sortDir],
        limit: row.limit,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

/** The evaluation spec of a stored row, so one read runs exactly what the save validated. */
function specOf(row: { rules: unknown; sortField: SmartPlaylistSpec["sortField"]; sortDir: SmartPlaylistSpec["sortDir"]; limit: number | null }): SmartPlaylistSpec {
    return { rules: row.rules as SmartPlaylistSpec["rules"], sortField: row.sortField, sortDir: row.sortDir, limit: row.limit };
}

/** The spec parts a request sends beside the rule tree: absent or null takes each one's meaning. */
const specShape = {
    sortField: z.enum(SORT_FIELD_VALUES).nullable().optional(),
    sortDir: z.enum(SORT_DIR_VALUES).nullable().optional(),
    limit: z.number().int().min(MIN_LIMIT).max(MAX_LIMIT).nullable().optional(),
};

const createSchema = z.object({
    name: z.string().min(1).max(200),
    description: z.string().max(2000).nullable().optional(),
    rules: z.unknown(),
    ...specShape,
});

const updateSchema = z.object({
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).nullable().optional(),
    rules: z.unknown().optional(),
    ...specShape,
});

const previewSchema = z.object({
    rules: z.unknown(),
    offset: z.number().int().min(0).optional(),
    // The window's own size, never the result's: 50 rows unless the caller asks for another page of it.
    pageSize: limitField(PREVIEW_PAGE),
    ...specShape,
});

/** One page of the items route: where the window starts and how wide it is, bounded like every library page. */
const itemsQuerySchema = z.object({
    offset: offsetField,
    limit: limitField(50),
});

/**
 * The evaluation spec a request's parts mean: an absent or null sort part takes its default, and an
 * absent or null limit keeps every matching song.
 */
function specOfRequest(
    rules: SmartPlaylistSpec["rules"],
    data: { sortField?: SortFieldValue | null; sortDir?: SortDirValue | null; limit?: number | null },
): SmartPlaylistSpec {
    return {
        rules,
        sortField: SORT_FIELD_TO_ENUM[data.sortField ?? DEFAULT_SORT_FIELD],
        sortDir: SORT_DIR_TO_ENUM[data.sortDir ?? DEFAULT_SORT_DIR],
        limit: data.limit ?? null,
    };
}

/**
 * The rule tree of a parsed body, or null once the refusal is sent: the tree is checked strictly
 * (rules.ts), and a tree that is refused is named in the log, never echoed back.
 */
function rulesOrRefuse(req: Request, res: Response, input: unknown) {
    try {
        return validateRules(input);
    } catch (error) {
        if (error instanceof RulesError) {
            refuseRequest(req, res, error.message, "Invalid rules");
            return null;
        }
        throw error;
    }
}

/** The caller's own smart playlist named by `:id`, or null once the refusal is sent. */
async function ownedSmartPlaylist(req: Request, res: Response) {
    const row = await prisma.smartPlaylist.findUnique({
        where: { id: req.params.id },
        select: { ...smartPlaylistFields, userId: true },
    });
    if (!row) {
        res.status(404).json({ error: "Smart playlist not found" });
        return null;
    }
    if (row.userId !== req.user!.id) {
        res.status(403).json({ error: "Access denied" });
        return null;
    }
    return row;
}

/**
 * One page of one evaluation as the track rows the playlists API sends: the evaluated ids, minus any
 * that left the library or stopped being playable while they were cached (the playable-song rule,
 * applied where the page is served), then one page of them hydrated with the fields a track row
 * reads. Which ids survive is one light check over the whole result, so every page stays aligned; only the rows the
 * page shows are hydrated, under the same playable-song rule. The two reads are not one: a row that goes between
 * them is dropped from its page while the count holds it until the next evaluation re-keys.
 */
async function evaluatedPage(userId: string, segment: string, spec: SmartPlaylistSpec, offset: number, pageSize: number) {
    const evaluated = await evaluateCachedIds(userId, segment, spec);
    if (evaluated.length === 0) return { tracks: [], total: 0, offset, limit: pageSize };
    const present = await prisma.track.findMany({
        where: { id: { in: evaluated }, ...PLAYABLE_SONG },
        select: { id: true },
    });
    const there = new Set(present.map((row) => row.id));
    const kept = evaluated.filter((id) => there.has(id));
    const pageIds = kept.slice(offset, offset + pageSize);
    const rows =
        pageIds.length === 0
            ? []
            : await prisma.track.findMany({
                  where: { id: { in: pageIds }, ...PLAYABLE_SONG },
                  select: {
                      id: true,
                      title: true,
                      displayTitle: true,
                      duration: true,
                      album: {
                          select: {
                              id: true,
                              title: true,
                              coverUrl: true,
                              artist: { select: { id: true, name: true } },
                          },
                      },
                  },
              });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const tracks = pageIds.flatMap((id) => {
        const row = byId.get(id);
        return row
            ? [
                  {
                      id: row.id,
                      title: row.title,
                      displayTitle: row.displayTitle,
                      duration: row.duration,
                      album: {
                          id: row.album.id,
                          title: row.album.title,
                          coverArt: row.album.coverUrl,
                          artist: { id: row.album.artist.id, name: row.album.artist.name },
                      },
                  },
              ]
            : [];
    });
    return { tracks, total: kept.length, offset, limit: pageSize };
}

// GET /smart-playlists - every smart playlist this person owns.
router.get("/", async (req, res) => {
    try {
        const rows = await prisma.smartPlaylist.findMany({
            where: { userId: req.user!.id },
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            select: smartPlaylistFields,
        });
        res.json(rows.map(namedSmartPlaylist));
    } catch (error) {
        logger.error("Get smart playlists error:", error);
        res.status(500).json({ error: "Failed to get smart playlists" });
    }
});

// POST /smart-playlists - one new smart playlist, owned by the caller. A null sort part takes its
// default, a null limit is the no-cap value it names, and the stored row holds what was sent.
router.post("/", async (req, res) => {
    try {
        const parsed = createSchema.safeParse(req.body);
        if (!parsed.success) return invalidRequest(req, res, parsed.error);
        const rules = rulesOrRefuse(req, res, parsed.data.rules);
        if (rules === null) return;
        const spec = specOfRequest(rules, parsed.data);

        const row = await prisma.smartPlaylist.create({
            data: {
                userId: req.user!.id,
                name: parsed.data.name,
                description: parsed.data.description ?? null,
                rules: spec.rules as object,
                sortField: spec.sortField,
                sortDir: spec.sortDir,
                limit: spec.limit,
            },
            select: smartPlaylistFields,
        });
        res.json(namedSmartPlaylist(row));
    } catch (error) {
        logger.error("Create smart playlist error:", error);
        res.status(500).json({ error: "Failed to create smart playlist" });
    }
});

// POST /smart-playlists/preview - the songs of rules nobody has saved yet. The body holds the whole
// spec and where the window starts: the limit caps the result and the answer draws one window of it
// (pageSize rows, 50 by default), with the whole capped size as total.
router.post("/preview", async (req, res) => {
    try {
        const parsed = previewSchema.safeParse(req.body);
        if (!parsed.success) return invalidRequest(req, res, parsed.error);
        const rules = rulesOrRefuse(req, res, parsed.data.rules);
        if (rules === null) return;
        const spec = specOfRequest(rules, parsed.data);

        const offset = parsed.data.offset ?? 0;
        res.json(await evaluatedPage(req.user!.id, "preview", spec, offset, parsed.data.pageSize));
    } catch (error) {
        logger.error("Preview smart playlist error:", error);
        res.status(500).json({ error: "Failed to preview smart playlist" });
    }
});

// GET /smart-playlists/:id
router.get("/:id", async (req, res) => {
    try {
        const row = await ownedSmartPlaylist(req, res);
        if (row === null) return;
        res.json(namedSmartPlaylist(row));
    } catch (error) {
        logger.error("Get smart playlist error:", error);
        res.status(500).json({ error: "Failed to get smart playlist" });
    }
});

// PATCH /smart-playlists/:id - any part of the spec or its name and description, owner only. A
// changed rule tree, sort or limit is a changed hash in the cache key, so nothing is dropped here.
router.patch("/:id", async (req, res) => {
    try {
        const row = await ownedSmartPlaylist(req, res);
        if (row === null) return;
        const parsed = updateSchema.safeParse(req.body);
        if (!parsed.success) return invalidRequest(req, res, parsed.error);
        const data = parsed.data;
        let rules: SmartPlaylistSpec["rules"] | null = null;
        if (data.rules !== undefined) {
            rules = rulesOrRefuse(req, res, data.rules);
            if (rules === null) return;
        }

        const updated = await prisma.smartPlaylist.update({
            where: { id: row.id },
            data: {
                ...(data.name !== undefined && { name: data.name }),
                ...(data.description !== undefined && { description: data.description }),
                ...(rules !== null && { rules: rules as object }),
                // A named sort part sent as null takes its default, like on a create; a null limit is
                // the no-cap value it names, not a default.
                ...(data.sortField !== undefined && { sortField: SORT_FIELD_TO_ENUM[data.sortField ?? DEFAULT_SORT_FIELD] }),
                ...(data.sortDir !== undefined && { sortDir: SORT_DIR_TO_ENUM[data.sortDir ?? DEFAULT_SORT_DIR] }),
                ...(data.limit !== undefined && { limit: data.limit }),
            },
            select: smartPlaylistFields,
        });
        res.json(namedSmartPlaylist(updated));
    } catch (error) {
        logger.error("Update smart playlist error:", error);
        res.status(500).json({ error: "Failed to update smart playlist" });
    }
});

// DELETE /smart-playlists/:id - the row goes, and its cached evaluations with it (one prefix drop;
// rule changes need none, they land on another key through the spec hash).
router.delete("/:id", async (req, res) => {
    try {
        const row = await ownedSmartPlaylist(req, res);
        if (row === null) return;

        await prisma.smartPlaylist.delete({ where: { id: row.id } });
        await dropSegment(row.userId, row.id);
        res.json({ message: "Smart playlist deleted" });
    } catch (error) {
        logger.error("Delete smart playlist error:", error);
        res.status(500).json({ error: "Failed to delete smart playlist" });
    }
});

// GET /smart-playlists/:id/items - the current evaluated result, one page of it.
router.get("/:id/items", async (req, res) => {
    try {
        const row = await ownedSmartPlaylist(req, res);
        if (row === null) return;

        const parsed = itemsQuerySchema.safeParse(req.query);
        if (!parsed.success) return invalidRequest(req, res, parsed.error);
        // The page is a window on the result, bounded like every library page (paging.ts); the result
        // itself is only ever capped by the spec's limit.
        const { offset, limit: pageSize } = parsed.data;
        res.json(await evaluatedPage(row.userId, row.id, specOf(row), offset, pageSize));
    } catch (error) {
        logger.error("Get smart playlist items error:", error);
        res.status(500).json({ error: "Failed to get smart playlist items" });
    }
});

export default router;
