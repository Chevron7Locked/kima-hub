import express from "express";
import { logger } from "../utils/logger";
import { invalidRequest } from "../utils/errors";
import { z } from "zod";
import { LiveQueueEntry, isPublicListener, reportLive } from "../services/liveListening";
import {
    clearPlaybackState,
    clearQuery,
    queueLimit,
    readPlaybackState,
    saveWebState,
    webSaveAnswer,
    webSaveBody,
} from "../services/savedQueue";

const router = express.Router();

/** The limit, for the client, so it does not have to guess. */
router.get("/limit", async (_req, res) => {
    res.json({ maxQueueLength: await queueLimit() });
});

router.get("/", async (req, res) => {
    try {
        const userId = req.user!.id;
        res.json(await readPlaybackState(userId));
    } catch (error) {
        logger.error("Get playback state error:", error);
        res.status(500).json({ error: "Failed to get playback state" });
    }
});

router.post("/", async (req, res) => {
    try {
        const userId = req.user!.id;
        const read = webSaveBody.safeParse(req.body);
        if (!read.success) return invalidRequest(req, res, read.error, webSaveAnswer(read.error));

        const answer = await saveWebState(userId, read.data);
        if ("changed" in answer) return res.status(409).json(answer.changed);
        res.json(answer.saved);
    } catch (error) {
        logger.error("Save playback state error:", error);
        res.status(500).json({ error: "Failed to save playback state" });
    }
});

/** A place or a length in milliseconds: a number of 0 or more, rounded. Null, text, true and [] are refused. */
const millis = z.number().min(0).transform(Math.round);
const liveQueueEntry = z.object({ trackId: z.string(), duration: millis });

/** A live report. A queue that is not an array is read as none; an entry without a text id or a length is dropped. */
const liveBody = z.object({
    status: z.enum(["playing", "paused", "stopped"]),
    trackId: z.string().min(1),
    position: millis,
    duration: millis,
    queue: z
        .array(z.unknown())
        .catch([])
        .transform((entries): LiveQueueEntry[] =>
            entries.flatMap((entry) => {
                const read = liveQueueEntry.safeParse(entry);
                return read.success ? [read.data] : [];
            }),
        ),
});

// The web player's play/pause/seek/track changes, for the public live trip. Players only send
// them when /system/features says so; anyone else still gets a 404, which silences them.
router.post("/live", async (req, res) => {
    try {
        if (!(await isPublicListener(req.user!.id))) {
            return res.status(404).json({ error: "Not available" });
        }
        const report = liveBody.safeParse(req.body);
        if (!report.success) return invalidRequest(req, res, report.error, "status, trackId, position and duration are required");
        reportLive(report.data);
        res.json({ ok: true });
    } catch (error) {
        // Not a 404: that would silence the player for the session over one failed lookup.
        logger.error("Live playback report error:", error);
        res.status(500).json({ error: "Failed to report live playback" });
    }
});

// Clear playback state (when user stops playback completely)
router.delete("/", async (req, res) => {
    try {
        const query = clearQuery.safeParse(req.query);
        if (!query.success) return invalidRequest(req, res, query.error);
        const cleared = await clearPlaybackState(req.user!.id, query.data.expectedUpdatedAt ?? null);
        if ("changed" in cleared) return res.status(409).json(cleared.changed);
        res.json({ success: true, cleared: cleared.cleared });
    } catch (error) {
        logger.error("Delete playback state error:", error);
        res.status(500).json({ error: "Failed to delete playback state" });
    }
});

export default router;
