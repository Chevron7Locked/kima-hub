/** One request for the whole Stats page; the gathers run concurrently. The
 * server section is omitted, not zeroed, for non-admins. Actions (clearing
 * caches and jobs, retrying failures) use their own endpoints. */

import { Router } from "express";
import { z } from "zod";
import { config } from "../config";
import { logger } from "../utils/logger";
import { invalidRequest, refuseRequest } from "../utils/errors";
import { hourDetail, listeningStats, regionDetail, trackListenCount } from "../services/stats/listening";
import { shelfStats } from "../services/stats/shelf";
import { signature } from "../services/stats/signature";
import { playableSlice, type Slice } from "../services/stats/playable";
import { asPeriod, withListens } from "../services/stats/listens";
import { spokenStats } from "../services/stats/spoken";
import { systemStats } from "../services/stats/system";
import { wholeNumberField } from "../utils/wholeNumber";
import {
    auditFalseStarts,
    collapseDuplicateRows,
    ignoreTracks,
    removeFalseStarts,
    unignoreTracks,
} from "../services/playHistoryRepair";

const router = Router();

/** A window of plays: 30d, 12mo, or all time for anything else. */
const periodField = z.string().optional().transform(asPeriod);
const pageQuery = z.object({ tz: z.string().optional(), period: periodField });
const hourQuery = z.object({
    dow: wholeNumberField.pipe(z.number().min(0).max(6)),
    hour: wholeNumberField.pipe(z.number().min(0).max(23)),
    tz: z.string().optional(),
    period: periodField,
});
const gridPoint = wholeNumberField.pipe(z.number().min(1).max(24));
const regionQuery = z.object({ x: gridPoint, y: gridPoint, period: periodField });
/**
 * GET /stats?tz=Europe/London. The timezone is the client's own IANA zone; without it the hour-of-day grid would be
 * drawn in UTC.
 */
router.get("/", async (req, res) => {
    try {
        const userId = req.user!.id;
        const isAdmin = req.user!.role === "admin";
        const asked = pageQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { tz, period } = asked.data;

        // Shelf, spoken and system are all-time: they are not made of plays, and a
        // window would give true but useless numbers. The page labels them so.
        // The two sections made of plays read one fold of them: the page folds once.
        const [[listening, sig], shelf, spoken, system] = await Promise.all([
            withListens(userId, period, async (listens) =>
                Promise.all([listeningStats(listens, tz), signature(listens, tz ?? "UTC")]),
            ),
            shelfStats(userId),
            spokenStats(userId),
            isAdmin ? systemStats(config.version) : Promise.resolve(undefined),
        ]);

        res.json({ period, listening, shelf, spoken, signature: sig, ...(system ? { system } : {}) });
    } catch (error) {
        logger.error("[Stats] failed to gather:", error);
        res.status(500).json({ error: "Failed to load stats" });
    }
});

/**
 * GET /stats/hour?dow=4&hour=19&tz=...: what was playing in one cell of the week. Separate from the page's own read
 * because most visits never ask it and 168 cells of track lists is a large payload.
 */
router.get("/hour", async (req, res) => {
    try {
        const asked = hourQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { dow, hour, tz, period } = asked.data;
        res.json(await hourDetail(req.user!.id, dow, hour, tz, period));
    } catch (error) {
        logger.error("[Stats] hour detail failed:", error);
        res.status(500).json({ error: "Failed to read that hour" });
    }
});

/**
 * GET /stats/tracks?of=never: a slice of the page as something you can play. Every value of `of` matches a figure
 * the page already states.
 */
const SLICES = ["top", "never", "core", "key", "decade"] as const satisfies readonly Slice[];
const sliceQuery = z.object({
    of: z.enum(SLICES),
    key: z.string().optional(),
    decade: z
        .string()
        .optional()
        .transform((decade) => (decade ? Number(decade) : undefined)),
    // NaN is not nullish, so it must be dropped here rather than defaulted later.
    limit: z
        .string()
        .optional()
        .transform((limit) => (Number.isFinite(Number(limit)) ? Number(limit) : undefined)),
    period: periodField,
});

router.get("/tracks", async (req, res) => {
    try {
        const asked = sliceQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { of, ...slice } = asked.data;
        const tracks = await playableSlice({ userId: req.user!.id, slice: of, ...slice });
        res.json({ tracks });
    } catch (error) {
        logger.error("[Stats] playable slice failed:", error);
        res.status(500).json({ error: "Couldn't gather those tracks" });
    }
});

/**
 * GET /stats/track/:id/plays: this person's listens of one track, for the player bar. Its own tiny read, not a field
 * on the track payload: the count changes as you listen and the payload is cached.
 */
router.get("/track/:id/plays", async (req, res) => {
    try {
        const id = String(req.params.id ?? "");
        if (!id || id.length > 64) return refuseRequest(req, res, "id: empty or over 64 characters");
        res.json({ plays: await trackListenCount(req.user!.id, id) });
    } catch (error) {
        logger.error("[Stats] track play count failed:", error);
        res.status(500).json({ error: "Couldn't count that track" });
    }
});

/** GET /stats/region?x=12&y=18 — what sits at one point of the taste plot. */
router.get("/region", async (req, res) => {
    try {
        const asked = regionQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { x, y, period } = asked.data;
        res.json(await regionDetail(req.user!.id, x, y, undefined, period));
    } catch (error) {
        logger.error("[Stats] region detail failed:", error);
        res.status(500).json({ error: "Failed to read that region" });
    }
});

/* ── The play-history audit ──────────────────────────────────────────────────
 * A permanent maintenance tool beside the stats it corrects. Reading is
 * separate from acting; acting takes track ids only.
 * ─────────────────────────────────────────────────────────────────────────── */

/** At most this many tracks may be named in one action. */
const MAX_TRACKS_PER_ACTION = 2000;

const trackListSchema = z.object({
    trackIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_TRACKS_PER_ACTION),
});

/** GET /stats/false-starts — what the audit can prove, grouped by track. */
router.get("/false-starts", async (req, res) => {
    try {
        res.json(await auditFalseStarts(req.user!.id));
    } catch (error) {
        logger.error("[Stats] false-start audit failed:", error);
        res.status(500).json({ error: "Failed to read your play history" });
    }
});

/** POST /stats/false-starts/collapse — merge duplicate records into one row each.
 * No track list: a row written while the track was still playing is a listen
 * already counted, so this half needs no judgement. */
router.post("/false-starts/collapse", async (req, res) => {
    try {
        res.json(await collapseDuplicateRows(req.user!.id));
    } catch (error) {
        logger.error("[Stats] collapse failed:", error);
        res.status(500).json({ error: "That didn't finish" });
    }
});

/** POST /stats/false-starts/remove — delete the provable ones on these tracks. */
router.post("/false-starts/remove", async (req, res) => {
    try {
        const { trackIds } = trackListSchema.parse(req.body);
        res.json(await removeFalseStarts(req.user!.id, trackIds));
    } catch (error) {
        if (error instanceof z.ZodError) return invalidRequest(req, res, error);
        logger.error("[Stats] false-start removal failed:", error);
        res.status(500).json({ error: "That didn't finish" });
    }
});

/** POST /stats/false-starts/ignore — stop raising these. Deletes nothing. */
router.post("/false-starts/ignore", async (req, res) => {
    try {
        const { trackIds } = trackListSchema.parse(req.body);
        res.json(await ignoreTracks(req.user!.id, trackIds));
    } catch (error) {
        if (error instanceof z.ZodError) return invalidRequest(req, res, error);
        logger.error("[Stats] ignore failed:", error);
        res.status(500).json({ error: "That didn't finish" });
    }
});

/** POST /stats/false-starts/restore — put ignored tracks back in the audit. */
router.post("/false-starts/restore", async (req, res) => {
    try {
        const { trackIds } = trackListSchema.parse(req.body);
        res.json(await unignoreTracks(req.user!.id, trackIds));
    } catch (error) {
        if (error instanceof z.ZodError) return invalidRequest(req, res, error);
        logger.error("[Stats] restore failed:", error);
        res.status(500).json({ error: "That didn't finish" });
    }
});

export default router;
