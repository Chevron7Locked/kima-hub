import { Router, Request, Response } from "express";
import { logger } from "../utils/logger";
import { prisma, Prisma } from "../utils/db";
import { redisClient } from "../utils/redis";
import { getSystemSettings, saveSystemSettings } from "../utils/systemSettings";
import { eventBus } from "../services/eventBus";
import { startEnrichmentNow } from "../workers/unifiedEnrichment";
import { ownedSongSql } from "../utils/playableSong";
import * as stageRecords from "../services/stages/stageRecords";
import { refusedReport } from "../services/stages/refusedReport";
import os from "os";
import { isInternalSecret } from "../utils/internalSecret";
import { invalidRequest } from "../utils/errors";
import { z } from "zod";
import { featureDetection } from "../services/featureDetection";

/**
 * Whether the slider shows the analyzer as running. Redis being unreachable is not evidence it is up, so an error reads
 * as not running here; the scheduler's own checks let the error stop the cycle instead.
 */
async function shownRunning(running: () => Promise<boolean>): Promise<boolean> {
    try {
        return await running();
    } catch {
        return false;
    }
}

/**
 * Where a worker-count change stands: in use, saved but not acknowledged by a running analyzer, or no analyzer running.
 */
type WorkerCountState = "applied" | "unacknowledged" | "offline";

/** The line under the worker slider. */
function describeWorkers(workers: number, cpuCores: number, state: WorkerCountState): string {
    if (state === "applied") return `Using ${workers} of ${cpuCores} available CPU cores`;
    if (state === "unacknowledged") {
        return `Saved. The analyzer is running but did not acknowledge the change; it will use ${workers} core(s) after its next restart.`;
    }
    return `Saved, but no analyzer is running. It will use ${workers} of ${cpuCores} core(s) when it starts.`;
}

/** Publish a worker-count change and return how many analyzers received it, the only delivery evidence Redis gives. */
async function dispatchWorkerCount(
    channel: string,
    running: () => Promise<boolean>,
    workers: number,
): Promise<{ online: boolean; delivered: number }> {
    const delivered = await redisClient.publish(
        channel,
        JSON.stringify({ command: "set_workers", count: workers }),
    );
    const online = await running();
    if (delivered === 0) {
        logger.warn(
            `[Analysis] set_workers=${workers} published to ${channel} but no analyzer received it`,
        );
    }
    return { online, delivered };
}

/**
 * The analyzers' report body: the internal secret checked (403 without it), the track named (400 without one) and the
 * claim named (a report that names none is answered and ignored, so the caller stops on null as for the others).
 */
const reportBody = z.object({
    trackId: z.string().min(1),
    // A claim that is not text names none.
    jobId: z.string().optional().catch(undefined),
});
const vibeFailureBody = z.object({
    trackName: z.string().nullish(),
    errorMessage: z.string().nullish(),
    errorCode: z.string().nullish(),
});
const vibeStartBody = z.object({ force: z.boolean().default(false) });
const togetherBody = z.object({ together: z.boolean() });

async function analyzerReport(
    req: Request,
    res: Response,
    stage: "embedding",
): Promise<{ trackId: string; jobId?: string } | null> {
    if (!(await isInternalSecret(req.headers["x-internal-secret"]))) {
        res.status(403).json({ error: "Forbidden" });
        return null;
    }
    const body = reportBody.safeParse(req.body);
    if (!body.success) {
        invalidRequest(req, res, body.error);
        return null;
    }
    const { trackId, jobId: claim } = body.data;
    if (!stageRecords.reportNamesClaim(trackId, stage, claim)) {
        res.json({ message: "Report names no claim; ignored" });
        return null;
    }
    return { trackId, jobId: claim };
}

const router = Router();

/**
 * POST /api/analysis/retry-failed
 * Retry failed analysis jobs (admin only)
 */
router.post("/retry-failed", async (_req, res) => {
    try {
        // Reopen analysis records with a fresh budget, their Track columns mirrored in the same transaction. A song
        // whose file is gone, a running record and one a person parked stay as they are.
        const reopen = (retryable: boolean) => stageRecords.askAgain({
            stages: ["analysis"],
            statuses: ["failed"],
            retryable,
            reopenableOnly: true,
            evidence: { reopenedBy: "retry-failed" },
        });
        const failed = await reopen(true);
        const permanentlyFailed = await reopen(false);

        // Mark related enrichment failures as resolved
        await prisma.enrichmentFailure.updateMany({
            where: {
                entityType: "audio",
                resolved: false,
            },
            data: {
                resolved: true,
                resolvedAt: new Date(),
            },
        });

        const totalReset = failed + permanentlyFailed;
        res.json({
            message: `Reset ${totalReset} failed tracks to pending`,
            reset: totalReset,
            failed,
            permanentlyFailed,
        });
    } catch (error: any) {
        logger.error("Retry failed error:", error);
        res.status(500).json({ error: "Failed to retry analysis" });
    }
});

/**
 * GET and PUT for one analyzer's worker-count slider: the saved count, the machine's cores, a recommendation and
 * whether the change reached a running analyzer. The audio analyzer and CLAP each have one.
 */
function workerSlider(
    path: string,
    slider: {
        field: "audioAnalyzerWorkers" | "clapWorkers";
        channel: string;
        running: () => Promise<boolean>;
        minRecommended: number;
        name: string;
    },
) {
    const recommendedFor = (cpuCores: number) => Math.max(slider.minRecommended, Math.floor(cpuCores / 2));

    router.get(path, async (_req, res) => {
        try {
            const settings = await getSystemSettings();
            const cpuCores = os.cpus().length;
            const currentWorkers = settings?.[slider.field] || 2;
            const online = await slider.running();

            res.json({
                workers: currentWorkers,
                cpuCores,
                recommended: recommendedFor(cpuCores),
                analyzerOnline: online,
                description: describeWorkers(currentWorkers, cpuCores, online ? "applied" : "offline"),
            });
        } catch (error: any) {
            logger.error(`Get ${slider.name} config error:`, error);
            res.status(500).json({ error: `Failed to get ${slider.name} configuration` });
        }
    });

    router.put(path, async (req, res) => {
        try {
            const cpuCores = os.cpus().length;
            const workersRange = `a number from 1 to ${cpuCores}`;
            const body = z
                .object({ workers: z.number(workersRange).min(1, workersRange).max(cpuCores, workersRange) })
                .safeParse(req.body);
            if (!body.success) return invalidRequest(req, res, body.error);
            const { workers } = body.data;

            await saveSystemSettings({ [slider.field]: workers });

            const { online, delivered } = await dispatchWorkerCount(slider.channel, slider.running, workers);

            logger.info(`[Analysis] ${slider.field} set to ${workers} (delivered to ${delivered} listener(s))`);

            res.json({
                workers,
                cpuCores,
                recommended: recommendedFor(cpuCores),
                analyzerOnline: online,
                delivered,
                description: describeWorkers(workers, cpuCores, delivered > 0 ? "applied" : online ? "unacknowledged" : "offline"),
            });
        } catch (error: any) {
            logger.error(`Update ${slider.name} config error:`, error);
            res.status(500).json({ error: `Failed to update ${slider.name} configuration` });
        }
    });
}

workerSlider("/workers", {
    field: "audioAnalyzerWorkers",
    channel: "audio:analysis:control",
    running: () => shownRunning(() => featureDetection.analyzerRunning()),
    minRecommended: 2,
    name: "worker",
});

workerSlider("/clap-workers", {
    field: "clapWorkers",
    channel: "audio:clap:control",
    running: () => shownRunning(() => featureDetection.clapRunning()),
    minRecommended: 1,
    name: "CLAP worker",
});

/**
 * POST /api/analysis/vibe/failure
 * Record a vibe embedding failure (called by CLAP analyzer)
 */
router.post("/vibe/failure", async (req, res) => {
    try {
        const report = await analyzerReport(req, res, "embedding");
        if (!report) return;
        const body = vibeFailureBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { trackName, errorMessage, errorCode } = body.data;

        // The stage record is the only record of this failure: the failures API
        // reads TrackStage for track stages, so no EnrichmentFailure row is written.
        // Record the CLAP worker's failure on its retry ladder, so it closes when
        // the ladder runs out.
        const took = await stageRecords.fail(
            report.trackId,
            "embedding",
            "clap",
            new Error(errorMessage || "Vibe embedding generation failed"),
            { reportedCode: errorCode, trackName },
            report.jobId,
        );
        if (!took) logger.debug(`[Analysis] ${refusedReport(report.trackId, "embedding", report.jobId)}`);

        res.json({ message: "Failure recorded" });
        eventBus.emit({ type: "enrichment:progress", userId: "*", payload: { phase: "vibe" } });
    } catch (error: any) {
        logger.error("Record vibe failure error:", error);
        res.status(500).json({ error: "Failed to record failure" });
    }
});

/** Without force, how many missing embeddings one POST /vibe/start reopens. */
const VIBE_START_BATCH = 500;

/**
 * POST /api/analysis/vibe/start: queues tracks for vibe embedding generation (admin only). With `force`, every
 * track's embedding is made again; the old ones stay readable until replaced.
 */
router.post("/vibe/start", async (req, res) => {
    try {
        const body = vibeStartBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { force } = body.data;

        if (force) {
            // Force reopens every embedding question without deleting anything: the old embeddings stay readable for
            // the vibe map until each is overwritten.
            await stageRecords.askAgain({
                stages: ["embedding"],
                reopenableOnly: true,
                clearDecision: true,
            });
            logger.info(
                "Re-opened every vibe embedding question for re-generation (existing embeddings stay readable until each is overwritten)",
            );
        } else {
            // Reopen embedding questions for analysed tracks with no embedding row, so the
            // stage queue offers them. Gating reads the analysis record, not the column.
            await stageRecords.askAgain({
                stages: ["embedding"],
                statuses: ["done", "failed"],
                reopenableOnly: true,
                clearDecision: true,
                afterAnswerOf: "analysis",
                withoutSoundVector: true,
                limit: VIBE_START_BATCH,
            });
        }

        // Owed work: analysed library songs whose embedding question is open (Discover songs are never enriched). After
        // a force, the old rows still exist, so the "row missing" filter does not apply.
        const owedRows = await prisma.$queryRaw<Array<{ count: bigint }>>`
            SELECT count(*) FROM "TrackStage" ts
            JOIN "TrackStage" a ON a."trackId" = ts."trackId" AND a.stage = 'analysis' AND a.status = 'done'
            WHERE ts.stage = 'embedding'
              AND ts.status IN ('pending', 'failed', 'working')
              AND ts.retryable = true
              AND EXISTS (SELECT 1 FROM "Track" lt WHERE lt.id = ts."trackId" AND ${ownedSongSql("lt")})
              AND (ts."nextRetryAt" IS NULL OR ts."nextRetryAt" <= now())
              ${force ? Prisma.empty : Prisma.sql`AND NOT EXISTS (SELECT 1 FROM track_embeddings te WHERE te.track_id = ts."trackId")`}
        `;
        const queued = Number(owedRows[0]?.count ?? 0);

        if (queued === 0) {
            return res.json({
                message: "All tracks have vibe embeddings",
                queued: 0,
            });
        }

        // An admin asked for this, so lift any stop and feed the queue now.
        await startEnrichmentNow();

        logger.info(`${queued} tracks owed vibe embedding${force ? " (force reset)" : ""}`);

        res.json({
            message: `Queued ${queued} tracks for vibe embedding`,
            queued,
        });
    } catch (error: any) {
        logger.error("Start vibe embedding error:", error);
        res.status(500).json({ error: "Failed to start vibe embedding" });
    }
});

/**
 * POST /api/analysis/vibe/success
 * Resolve failure records when a vibe embedding succeeds (called by CLAP analyzer)
 */
router.post("/vibe/success", async (req, res) => {
    try {
        const report = await analyzerReport(req, res, "embedding");
        if (!report) return;

        // The embedding stage record is the failure record, so answering it here also
        // clears it from the failures list.
        const took = await stageRecords.answer(report.trackId, "embedding", "clap", { outcome: "embedded" }, report.jobId);
        if (!took) logger.debug(`[Analysis] ${refusedReport(report.trackId, "embedding", report.jobId)}`);

        res.json({ message: "Stale failures resolved" });
        eventBus.emit({ type: "enrichment:progress", userId: "*", payload: { phase: "vibe" } });
    } catch (error: any) {
        logger.error("Resolve vibe failure error:", error);
        res.status(500).json({ error: "Failed to resolve failures" });
    }
});

/**
 * GET /api/analysis/together
 * Whether audio analysis and sound vectors run side by side (true) or one after the other (false, the default).
 */
router.get("/together", async (_req, res) => {
    try {
        const settings = await getSystemSettings();
        res.json({ together: settings?.analysisAndVectorsTogether === true });
    } catch (error) {
        logger.error("Get analysis-and-vectors setting error:", error);
        res.status(500).json({ error: "Failed to read the setting" });
    }
});

/**
 * PUT /api/analysis/together
 * Body { together: boolean }. New work follows it from the next claim; work already handed out finishes as it is.
 */
router.put("/together", async (req, res) => {
    const body = togetherBody.safeParse(req.body);
    if (!body.success) return invalidRequest(req, res, body.error);
    const { together } = body.data;
    try {
        await saveSystemSettings({ analysisAndVectorsTogether: together });
        logger.info(`Audio analysis and sound vectors now run ${together ? "side by side" : "one after the other"}`);
        res.json({ together });
    } catch (error) {
        logger.error("Set analysis-and-vectors setting error:", error);
        res.status(500).json({ error: "Failed to save the setting" });
    }
});

export default router;
