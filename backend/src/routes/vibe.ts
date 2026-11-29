import { Router, type Request, type Response } from "express";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { logger } from "../utils/logger";
import { UserFacingError, invalidRequest, refuseRequest } from "../utils/errors";
import { z } from "zod";
import { findSimilarTracks } from "../services/hybridSimilarity";
import { getMoodSummary, getVibeMap, type MapResponse } from "../services/vibeMap";
import { currentMoodSnapshot, moodOutput } from "../services/moodBucketService";
import { generateSongPath } from "../services/songPath";
import { searchTracksByText } from "../services/textEmbeddingBridge";
import { SELF_SCORE, blendSelfScore } from "../services/matching/formula";
import { matchingContext, rankMatches, weightedTracks } from "../services/matching/rank";
import { createHash } from "node:crypto";
import { limitField } from "./library/paging";
import { prisma } from "../utils/db";
import { PLAYABLE_SONG } from "../utils/playableSong";

const router = Router();
const gzipAsync = promisify(gzip);

const CUID_RE = /^c[a-z0-9]{20,30}$/;

const trackId = z.string().regex(CUID_RE, "not a track id");
const trackIds = z.array(trackId).max(10);
const pathBody = z
    .object({
        startTrackId: trackId,
        endTrackId: trackId,
        // A whole number of songs; an absent one takes the default.
        length: z.number().int().nullish(),
        mode: z.string().nullish(),
    })
    .refine((body) => body.startTrackId !== body.endTrackId, "startTrackId and endTrackId are the same track");
const alchemyBody = z.object({ add: trackIds.min(1), subtract: trackIds.default([]), limit: limitField(20, 100) });
const similarQuery = z.object({ limit: limitField(20, 100) });
const textSearchBody = z.object({
    query: z
        .string()
        .max(500)
        .transform((query) => query.trim())
        .refine((query) => query.length >= 2, "at least 2 characters required"),
    limit: limitField(20, 100),
});

/** Whether `id` is a playable song: the vibe answers speak only of songs a person can play. */
async function isPlayableSong(id: string): Promise<boolean> {
    return (await prisma.track.count({ where: { id, ...PLAYABLE_SONG } })) > 0;
}

function sanitizeForLog(s: string): string {
    return s.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 100);
}

// A large library's map is tens of megabytes of JSON that compresses ~8x, and
// the app has no global compression middleware. Gzip it here, once per map
// content, not once per request.
let gzippedMap: { key: string; body: Buffer } | null = null;
async function sendMapJson(req: Request, res: Response, mapData: MapResponse) {
    const acceptsGzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    if (!acceptsGzip) {
        res.json(mapData);
        return;
    }
    // Keyed on the content itself, so a renamed track or a new cover is never served stale.
    const json = JSON.stringify(mapData);
    const key = createHash("sha1").update(json).digest("base64");
    if (gzippedMap?.key !== key) {
        gzippedMap = { key, body: await gzipAsync(Buffer.from(json)) };
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    res.send(gzippedMap.body);
}

/**
 * GET /api/vibe/map: every track's position and colour from the similarity
 * step; 202 while the first layout is pending.
 */
router.get("/map", async (req, res) => {
    try {
        const state = await getVibeMap();
        if (state.status === "computing") {
            res.status(202).json({ computing: true });
            return;
        }
        await sendMapJson(req, res, state.data);
    } catch (error) {
        logger.error("Vibe map error:", error);
        res.status(500).json({ error: "Failed to read the vibe map" });
    }
});

/** GET /api/vibe/mood-summary: just what the collection page needs from the map: each mood's share of the analysed
 * tracks and the mood each album and artist shares with its tracks. A few KB where the map is megabytes; 202 while
 * the first layout is pending, like the map. */
router.get("/mood-summary", async (_req, res) => {
    try {
        const state = await getMoodSummary();
        if (state.status === "computing") {
            res.status(202).json({ computing: true });
            return;
        }
        res.json(state.data);
    } catch (error) {
        logger.error("Vibe mood summary error:", error);
        res.status(500).json({ error: "Failed to read the mood summary" });
    }
});

/** The edited titles of these songs, by id (null for a song not edited), for answers the player queues. */
async function editedTitles(ids: string[]): Promise<Map<string, string | null>> {
    const rows = await prisma.track.findMany({ where: { id: { in: ids } }, select: { id: true, displayTitle: true } });
    return new Map(rows.map((r) => [r.id, r.displayTitle]));
}

/**
 * POST /api/vibe/path
 * Generate a smooth musical journey between two tracks.
 */
router.post("/path", async (req, res) => {
    try {
        const body = pathBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { startTrackId, endTrackId, length, mode } = body.data;

        const result = await generateSongPath(startTrackId, endTrackId, {
            length: length ? Math.max(5, Math.min(50, length)) : undefined,
            mode: mode === "discovery" ? "discovery" : "smooth",
        });

        const titles = await editedTitles([result.startTrack.id, ...result.path.map((t) => t.id), result.endTrack.id]);
        const withTitle = <T extends { id: string }>(t: T) => ({ ...t, displayTitle: titles.get(t.id) ?? null });
        res.json({
            ...result,
            startTrack: withTitle(result.startTrack),
            path: result.path.map(withTitle),
            endTrack: withTitle(result.endTrack),
        });
    } catch (error) {
        if (error instanceof UserFacingError) {
            return res.status(error.statusCode).json({ error: error.message });
        }
        logger.error("Song path error:", error);
        res.status(500).json({ error: "Failed to generate song path" });
    }
});

/** POST /api/vibe/alchemy
 * Tracks matching a blend on the matching formula: the add tracks weighted
 * 1/|add| each, the subtract tracks weighted -1/|subtract| each. */
router.post("/alchemy", async (req, res) => {
    try {
        const body = alchemyBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { add: addIds, subtract: subtractIds, limit } = body.data;

        const ctx = await matchingContext([...addIds, ...subtractIds]);
        const missingAdd = addIds.filter((id) => !ctx?.tracks.has(id));
        const missingSubtract = subtractIds.filter((id) => !ctx?.tracks.has(id));
        if (!ctx || missingAdd.length > 0 || missingSubtract.length > 0) {
            return res.status(400).json({
                error: "Some tracks have not been through the similarity step yet",
                missingAdd,
                missingSubtract,
            });
        }

        const inputs = [
            ...addIds.map((trackId) => ({ trackId, weight: 1 / addIds.length })),
            ...subtractIds.map((trackId) => ({ trackId, weight: -1 / subtractIds.length })),
        ];
        const blendSq = blendSelfScore(
            weightedTracks(ctx, inputs),
            ctx.state.genres,
            ctx.state.genreWeight ** 2,
        );
        if (!(blendSq > 0)) {
            return res.status(400).json({ error: "The tracks to add and to subtract cancel each other out" });
        }

        const rows = await rankMatches(ctx, inputs, { limit, counted: addIds });
        const scale = Math.sqrt(blendSq * SELF_SCORE);
        const titles = await editedTitles(rows.map((t) => t.id));

        res.json({
            tracks: rows.map((t) => {
                const match = t.score / scale;
                return {
                    id: t.id,
                    title: t.title,
                    displayTitle: titles.get(t.id) ?? null,
                    duration: t.duration,
                    distance: 1 - match,
                    similarity: Math.min(1, Math.max(0, match)),
                    album: { id: t.albumId, title: t.albumTitle, coverUrl: t.albumCoverUrl },
                    artist: { id: t.artistId, name: t.artistName },
                };
            }),
        });
    } catch (error) {
        logger.error("Alchemy error:", error);
        res.status(500).json({ error: "Failed to compute alchemy blend" });
    }
});

/**
 * GET /api/vibe/similar/:trackId
 * Tracks similar to a given track on the matching formula.
 */
router.get("/similar/:trackId", async (req, res) => {
    try {
        const { trackId } = req.params;
        if (!CUID_RE.test(trackId)) return refuseRequest(req, res, "trackId: not a track id");
        const asked = similarQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { limit } = asked.data;

        // "No such song" and "not analysed yet" are different answers to a client.
        if (!(await isPlayableSong(trackId))) return res.status(404).json({ error: "Song not found" });

        const tracks = await findSimilarTracks(trackId, limit);

        if (tracks.length === 0) {
            return res.status(404).json({
                error: "No similar tracks found",
                message: "This track may not have been analyzed yet, or no analyzer is running",
            });
        }

        const titles = await editedTitles(tracks.map((t) => t.id));
        res.json({
            sourceTrackId: trackId,
            tracks: tracks.map((t) => ({
                id: t.id,
                title: t.title,
                displayTitle: titles.get(t.id) ?? null,
                duration: t.duration,
                distance: t.distance,
                similarity: t.similarity,
                album: {
                    id: t.albumId,
                    title: t.albumTitle,
                    coverUrl: t.albumCoverUrl,
                },
                artist: {
                    id: t.artistId,
                    name: t.artistName,
                },
            })),
        });
    } catch (error) {
        logger.error("Hybrid similarity error:", error);
        res.status(500).json({ error: "Failed to find similar tracks" });
    }
});

/** pgvector's cosine distance as a 0-1 similarity. */
function distanceToSimilarity(distance: number): number {
    return Math.max(0, 1 - distance);
}

/**
 * POST /api/vibe/search: tracks by natural-language text via CLAP text embeddings. Returns the nearest `limit`, best
 * first, with no similarity cut-off (see searchTracksByText for why a floor does not work).
 */
router.post("/search", async (req, res) => {
    try {
        const body = textSearchBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { query: trimmedQuery, limit } = body.data;
        const rows = await searchTracksByText(trimmedQuery, limit);

        logger.debug(`[VIBE-SEARCH] "${sanitizeForLog(trimmedQuery)}": ${rows.length} tracks, top: ${rows[0]?.title || "none"}`);

        const titles = await editedTitles(rows.map((row) => row.id));
        res.json({
            query: trimmedQuery,
            tracks: rows.map((row) => ({
                id: row.id,
                title: row.title,
                displayTitle: titles.get(row.id) ?? null,
                duration: row.duration,
                trackNo: row.trackNo,
                distance: row.distance,
                similarity: distanceToSimilarity(row.distance),
                album: {
                    id: row.albumId,
                    title: row.albumTitle,
                    coverUrl: row.albumCoverUrl,
                },
                artist: {
                    id: row.artistId,
                    name: row.artistName,
                },
            })),
        });
    } catch (error) {
        logger.error("Vibe text search error:", error);
        if (error instanceof Error && error.message.includes("timed out")) {
            return res.status(504).json({
                error: "Text embedding service unavailable",
                message: "The CLAP analyzer service did not respond in time",
            });
        }
        res.status(500).json({ error: "Failed to search tracks by vibe" });
    }
});

/**
 * GET /api/vibe/mood/:trackId
 * The track's dominant mood, the same one that colours its star on the map.
 */
router.get("/mood/:trackId", async (req, res) => {
    try {
        const { trackId } = req.params;
        if (!CUID_RE.test(trackId)) return refuseRequest(req, res, "trackId: not a track id");
        const view = (await currentMoodSnapshot()).views.get(trackId);
        // "Unanalysed" is for a song that plays and has no scores yet; an id that is no playable song is not found.
        if (!view && !(await isPlayableSong(trackId))) return res.status(404).json({ error: "Song not found" });
        res.json({ dominantMood: moodOutput(view).dominantMood });
    } catch (error) {
        logger.error("Track mood error:", error);
        res.status(500).json({ error: "Failed to read the track's mood" });
    }
});

export default router;
