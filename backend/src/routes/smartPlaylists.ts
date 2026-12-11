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
 * request's sortField, sortDir and limit may be absent or null, and null means the default (title,
 * asc, 500). The preview takes its rules, sort, limit and offset in the JSON body, its limit both
 * capping the result and sizing the page; the items route takes offset and limit in the query, one
 * page of the stored spec's result. Both answer { tracks, total, offset, limit } where `total` is
 * the whole evaluated result after the spec's limit, and each track is the track row the playlists
 * API sends. A song that stopped being playable while its id was cached is dropped where the page
 * is served, which is the playable-song rule applied at the read.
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
import { parseLimit, parseOffset } from "./library/paging";
import { PLAYABLE_SONG } from "../utils/playableSong";
import { dropSegment } from "../services/smartPlaylists/cache";
import { evaluateCachedIds } from "../services/smartPlaylists/evaluation";
import {
    DEFAULT_LIMIT,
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
function specOf(row: { rules: unknown; sortField: SmartPlaylistSpec["sortField"]; sortDir: SmartPlaylistSpec["sortDir"]; limit: number }): SmartPlaylistSpec {
    return { rules: row.rules as SmartPlaylistSpec["rules"], sortField: row.sortField, sortDir: row.sortDir, limit: row.limit };
}

/** The spec parts a request sends beside the rule tree. Absent or null takes the default. */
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
    ...specShape,
});

/** The evaluation spec a request's parts mean: absent or null takes the default (rules.ts). */
function specOfRequest(
    rules: SmartPlaylistSpec["rules"],
    data: { sortField?: SortFieldValue | null; sortDir?: SortDirValue | null; limit?: number | null },
): SmartPlaylistSpec {
    return {
        rules,
        sortField: SORT_FIELD_TO_ENUM[data.sortField ?? DEFAULT_SORT_FIELD],
        sortDir: SORT_DIR_TO_ENUM[data.sortDir ?? DEFAULT_SORT_DIR],
        limit: data.limit ?? DEFAULT_LIMIT,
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
 * reads.
 */
async function evaluatedPage(userId: string, segment: string, spec: SmartPlaylistSpec, offset: number, pageSize: number) {
    const evaluated = await evaluateCachedIds(userId, segment, spec);
    const rows =
        evaluated.length === 0
            ? []
            : await prisma.track.findMany({
                  where: { id: { in: evaluated }, ...PLAYABLE_SONG },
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
    const kept = evaluated.filter((id) => byId.has(id));
    const tracks = kept.slice(offset, offset + pageSize).flatMap((id) => {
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

// POST /smart-playlists - one new smart playlist, owned by the caller. A spec part sent as null
// takes its default, and the stored row holds the resolved spec.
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
// spec and the page: its limit caps the result and is the page's size, its offset where the page
// starts.
router.post("/preview", async (req, res) => {
    try {
        const parsed = previewSchema.safeParse(req.body);
        if (!parsed.success) return invalidRequest(req, res, parsed.error);
        const rules = rulesOrRefuse(req, res, parsed.data.rules);
        if (rules === null) return;
        const spec = specOfRequest(rules, parsed.data);

        const offset = parsed.data.offset ?? 0;
        res.json(await evaluatedPage(req.user!.id, "preview", spec, offset, spec.limit));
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
                // A named part sent as null takes its default, like on a create.
                ...(data.sortField !== undefined && { sortField: SORT_FIELD_TO_ENUM[data.sortField ?? DEFAULT_SORT_FIELD] }),
                ...(data.sortDir !== undefined && { sortDir: SORT_DIR_TO_ENUM[data.sortDir ?? DEFAULT_SORT_DIR] }),
                ...(data.limit !== undefined && { limit: data.limit ?? DEFAULT_LIMIT }),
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

        const offset = parseOffset(req.query.offset);
        const pageSize = parseLimit(req.query.limit, 50, MAX_LIMIT);
        res.json(await evaluatedPage(row.userId, row.id, specOf(row), offset, pageSize));
    } catch (error) {
        logger.error("Get smart playlist items error:", error);
        res.status(500).json({ error: "Failed to get smart playlist items" });
    }
});

export default router;
