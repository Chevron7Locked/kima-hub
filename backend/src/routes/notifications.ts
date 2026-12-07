import { Router, Request, Response } from "express";
import { logger } from "../utils/logger";
import { invalidRequest } from "../utils/errors";
import { notificationService } from "../services/notificationService";
import { requireAcquirePermission } from "../middleware/auth";
import { prisma } from "../utils/db";
import { z } from "zod";
import { config } from "../config";
import * as downloadJobs from "../services/downloads/jobs";
import { failureReason } from "../services/downloads/failureReason";
import { createRetryJob, retryJobTarget, startPendingRetry } from "../services/pendingTrackRetry";
import { MANUAL_LINE_FULL, retryManualDownload } from "../services/downloads/manualSoulseek";

const router = Router();

const deduplicated = (running: { id: string }) => ({ success: true, newJobId: running.id, deduplicated: true });
const ALREADY_RETRIED = "This download was already retried or removed";

/**
 * GET /notifications
 * Get all uncleared notifications for the current user
 */
router.get(
    "/",
    async (req: Request, res: Response) => {
        try {
            logger.debug(
                `[Notifications] Fetching notifications for user ${
                    req.user!.id
                }`
            );
            const notifications = await notificationService.getForUser(
                req.user!.id
            );
            logger.debug(
                `[Notifications] Found ${notifications.length} notifications`
            );
            res.json(notifications);
        } catch (error: any) {
            logger.error("Error fetching notifications:", error);
            res.status(500).json({ error: "Failed to fetch notifications" });
        }
    }
);

/**
 * GET /notifications/unread-count
 * Get count of unread notifications
 */
router.get(
    "/unread-count",
    async (req: Request, res: Response) => {
        try {
            const count = await notificationService.getUnreadCount(
                req.user!.id
            );
            res.json({ count });
        } catch (error: any) {
            logger.error("Error fetching unread count:", error);
            res.status(500).json({ error: "Failed to fetch unread count" });
        }
    }
);

const clientNotificationSchema = z.object({
    type: z.enum(["error", "system"]),
    title: z.string().trim().min(1).max(120),
    message: z.string().trim().max(500).optional(),
    href: z.string().regex(/^\/[^/\\]/).max(200).optional(),
    // What a repeat replaces. Without one, the title is the key.
    groupKey: z.string().trim().min(1).max(120).optional(),
});

const CLIENT_ROWS_PER_USER = 50;

/** POST /notifications
 * Record an outcome the browser saw. One row per group key (the title when none is given), so a repeat replaces it,
 * and only the newest 50 keys are kept. */
router.post("/", async (req: Request, res: Response) => {
    const parsed = clientNotificationSchema.safeParse(req.body);
    if (!parsed.success) {
        return invalidRequest(req, res, parsed.error);
    }
    const { type, title, message, href, groupKey } = parsed.data;
    try {
        const notification = await notificationService.create({
            userId: req.user!.id,
            type,
            title,
            message,
            metadata: href ? { href } : undefined,
            // Under the client prefix whatever the browser sends, so it can never reach a server alert's row.
            groupKey: `client:${groupKey ?? title}`,
            renotify: true,
        });
        await notificationService.trimGroup(req.user!.id, "client:", CLIENT_ROWS_PER_USER);
        res.status(201).json(notification);
    } catch (error: any) {
        logger.error("Error creating notification:", error);
        res.status(500).json({ error: "Failed to create notification" });
    }
});

/**
 * POST /notifications/:id/read
 * Mark a notification as read
 */
router.post(
    "/:id/read",
    async (req: Request, res: Response) => {
        try {
            await notificationService.markAsRead(req.params.id, req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error marking notification as read:", error);
            res.status(500).json({
                error: "Failed to mark notification as read",
            });
        }
    }
);

/**
 * POST /notifications/read-all
 * Mark all notifications as read
 */
router.post(
    "/read-all",
    async (req: Request, res: Response) => {
        try {
            await notificationService.markAllAsRead(req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error marking all notifications as read:", error);
            res.status(500).json({
                error: "Failed to mark all notifications as read",
            });
        }
    }
);

/**
 * POST /notifications/:id/clear
 * Clear (dismiss) a notification
 */
router.post(
    "/:id/clear",
    async (req: Request, res: Response) => {
        try {
            await notificationService.clear(req.params.id, req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing notification:", error);
            res.status(500).json({ error: "Failed to clear notification" });
        }
    }
);

/**
 * POST /notifications/clear-all
 * Clear all notifications
 */
router.post(
    "/clear-all",
    async (req: Request, res: Response) => {
        try {
            await notificationService.clearAll(req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing all notifications:", error);
            res.status(500).json({
                error: "Failed to clear all notifications",
            });
        }
    }
);

/** GET /notifications/downloads/history
 * Get completed/failed downloads that haven't been cleared
 * Deduplicated by album subject (shows only most recent entry per album) */
router.get(
    "/downloads/history",
    async (req: Request, res: Response) => {
        try {
            const downloads = await prisma.downloadJob.findMany({
                where: {
                    userId: req.user!.id,
                    status: { in: downloadJobs.SETTLED_STATUSES },
                    cleared: false,
                },
                orderBy: { updatedAt: "desc" },
                take: 100, // Fetch more to account for duplicates
            });

            const seen = new Set<string>();
            const deduplicated = downloads.filter((download) => {
                if (seen.has(download.subject)) {
                    return false; // Skip duplicate
                }
                seen.add(download.subject);
                return true; // Keep first occurrence (most recent due to ordering)
            });

            res.json(deduplicated.slice(0, 50));
        } catch (error: any) {
            logger.error("Error fetching download history:", error);
            res.status(500).json({ error: "Failed to fetch download history" });
        }
    }
);

/**
 * GET /notifications/downloads/active
 * Get active downloads (pending/processing)
 */
router.get(
    "/downloads/active",
    async (req: Request, res: Response) => {
        try {
            const downloads = await prisma.downloadJob.findMany({
                where: {
                    userId: req.user!.id,
                    status: { in: downloadJobs.ACTIVE_STATUSES },
                },
                orderBy: { createdAt: "desc" },
            });
            res.json(downloads);
        } catch (error: any) {
            logger.error("Error fetching active downloads:", error);
            res.status(500).json({ error: "Failed to fetch active downloads" });
        }
    }
);

/**
 * POST /notifications/downloads/:id/clear Clear a download from history. A download still running answers 409; one that
 * is not there, or is another person's, 404.
 */
router.post(
    "/downloads/:id/clear",
    async (req: Request, res: Response) => {
        try {
            // A job still pending or processing is someone's running download: only a settled one is dismissed.
            const result = await downloadJobs.dismiss(req.user!.id, req.params.id);
            if (result === "running") return res.status(409).json({ error: "Download is still running" });
            if (result === "missing") return res.status(404).json({ error: "Download not found" });
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing download:", error);
            res.status(500).json({ error: "Failed to clear download" });
        }
    }
);

/**
 * POST /notifications/downloads/clear-all
 * Clear all completed/failed downloads from history
 */
router.post(
    "/downloads/clear-all",
    async (req: Request, res: Response) => {
        try {
            await downloadJobs.dismissAllSettled(req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing all downloads:", error);
            res.status(500).json({ error: "Failed to clear all downloads" });
        }
    }
);

/**
 * POST /notifications/downloads/:id/retry
 * Retry a failed download
 */
router.post(
    "/downloads/:id/retry",
    requireAcquirePermission,
    async (req: Request, res: Response) => {
        try {
            const failedJob = await downloadJobs.findRetryable(req.user!.id, req.params.id);

            if (!failedJob) {
                return res
                    .status(404)
                    .json({ error: "Download not found or not failed" });
            }

            const plan = downloadJobs.planRetry(failedJob);
            if ("refused" in plan) return res.status(400).json({ error: plan.refused });

            // A manual Soulseek download fetches the same peer file again, answered as a fresh download is.
            if (plan.kind === "manual") {
                const outcome = await retryManualDownload(failedJob, plan.file);
                if (outcome.kind === "full") return res.status(429).json({ error: MANUAL_LINE_FULL });
                if (outcome.kind === "alreadyRetried") return res.status(409).json({ error: ALREADY_RETRIED });
                // The file is there now (the failed job has left the list), or another person's download is fetching
                // it (the failed job stays, to retry if theirs fails).
                if (outcome.kind === "inLibrary") return res.json({ success: true, alreadyInLibrary: true });
                if (outcome.kind === "queuedByOther") return res.json({ success: true, alreadyQueued: true });
                if (outcome.kind === "alreadyRunning") {
                    return res.json(deduplicated({ id: outcome.jobId }));
                }
                return res.json({ success: true, newJobId: outcome.jobId });
            }

            // A pending-track retry job re-runs the pending-track retry flow
            if (plan.kind === "pending-track") {
                const { playlistId, pendingTrackId } = plan;

                // Checked before the failed row is cleared, so a song that is gone leaves its row to be dismissed.
                const pendingTrack = await prisma.playlistPendingTrack.findFirst({
                    where: { id: pendingTrackId, playlistId, playlist: { userId: req.user!.id } },
                });
                if (!pendingTrack) {
                    return res.status(404).json({ error: "Pending track not found" });
                }

                const outcome = await downloadJobs.retryOnce(failedJob, { type: "track", targetMbid: retryJobTarget(pendingTrack) }, (tx) =>
                    createRetryJob(req.user!.id, pendingTrack, { db: tx, discoveryBatchId: failedJob.discoveryBatchId })
                );
                if ("running" in outcome) return res.json(deduplicated(outcome.running));
                if ("alreadyRetried" in outcome) return res.status(409).json({ error: ALREADY_RETRIED });
                if ("refused" in outcome) return res.status(400).json({ error: outcome.refused });
                const job = outcome.replacement;
                const retry = await startPendingRetry(job, pendingTrack, "retry-pending-track");
                if ("refused" in retry) {
                    const { status, error, code } = retry.refused;
                    // The replacement exists and is failed, so the user sees it and can retry again.
                    return res.status(status).json({ success: false, newJobId: job.id, error, ...(code && { code }) });
                }
                return res.json({ success: true, newJobId: job.id });
            }

            // A Spotify import album is retried with Soulseek first
            if (plan.kind === "import") {
                const { artistName, albumTitle } = plan;
                const outcome = await downloadJobs.retryAlbum(failedJob, plan);
                if ("running" in outcome) return res.json(deduplicated(outcome.running));
                if ("alreadyRetried" in outcome) return res.status(409).json({ error: ALREADY_RETRIED });
                if ("refused" in outcome) return res.status(400).json({ error: outcome.refused });
                const newJobRecord = outcome.replacement;

                try {
                    // Try Soulseek first (async)
                    const { soulseekService } = await import(
                        "../services/soulseek"
                    );
                    const { getSystemSettings, SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT } = await import(
                        "../utils/systemSettings"
                    );

                    const settings = await getSystemSettings();
                    const musicPath = config.music.musicPath;

                    // Build track from album info (single track search using album as title)
                    const tracks = [
                        {
                            artist: artistName,
                            title: albumTitle,
                            album: albumTitle,
                        },
                    ];

                    logger.debug(
                        `[Retry] Trying Soulseek for ${artistName} - ${albumTitle}`
                    );

                    // Run Soulseek search async
                    soulseekService
                        .searchAndDownloadBatch(
                            tracks,
                            musicPath,
                            settings?.soulseekConcurrentDownloads ?? SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT,
                        )
                        .then(async (result) => {
                            if (result.successful > 0) {
                                // The scan is asked for before the job reads completed, so nobody who sees it completed
                                // finds the scan still to come, and a scan that cannot be asked for is logged without
                                // losing the completion. A full walk: the download folder is not recorded, so there is
                                // nothing narrower to scan.
                                const { requestScan } = await import(
                                    "../workers/scanRequest"
                                );
                                await requestScan({
                                    userId: req.user!.id,
                                    source: "retry-spotify-import",
                                }).catch((scanError) =>
                                    logger.error(`[Retry] Could not queue a scan for job ${newJobRecord.id}:`, scanError)
                                );
                                await downloadJobs.complete([newJobRecord], {
                                    source: "soulseek",
                                    tracksDownloaded: result.successful,
                                    files: result.files,
                                });
                                logger.debug(
                                    `[Retry] ✓ Soulseek downloaded ${result.successful} tracks for ${artistName} - ${albumTitle}`
                                );
                            } else {
                                // Soulseek failed, try Lidarr if we have an MBID
                                logger.debug(
                                    `[Retry] Soulseek failed, trying Lidarr for ${artistName} - ${albumTitle}`
                                );

                                if (plan.targetMbid) {
                                    const { simpleDownloadManager } = await import(
                                        "../services/simpleDownloadManager"
                                    );
                                    const lidarrResult =
                                        await simpleDownloadManager.startDownload(
                                            newJobRecord.id,
                                            artistName,
                                            albumTitle,
                                            plan.targetMbid,
                                            false
                                        );

                                    if (!lidarrResult.success) {
                                        await downloadJobs.fail(
                                            [newJobRecord],
                                            lidarrResult.error || "Both Soulseek and Lidarr failed"
                                        );
                                    }
                                } else {
                                    await downloadJobs.fail(
                                        [newJobRecord],
                                        "No tracks found on Soulseek, no MBID for Lidarr fallback"
                                    );
                                }
                            }
                        })
                        .catch(async (error) => {
                            logger.error(`[Retry] Soulseek error:`, error);
                            await downloadJobs.fail(
                                [newJobRecord],
                                failureReason(error, "Soulseek")
                            ).catch((failError) => logger.error(`[Retry] Could not fail job ${newJobRecord.id}:`, failError));
                        });

                    return res.json({ success: true, newJobId: newJobRecord.id });
                } catch (error: any) {
                    // The replacement could not start: it fails, so the user sees it and can retry again.
                    logger.error(`[Retry] Could not start job ${newJobRecord.id}:`, error);
                    const message = failureReason(error);
                    await downloadJobs.fail([newJobRecord], message).catch((failError) => logger.error(`[Retry] Could not fail job ${newJobRecord.id}:`, failError));
                    return res.json({ success: false, newJobId: newJobRecord.id, error: message });
                }
            }

            const { targetMbid, artistName, albumTitle } = plan;
            const outcome = await downloadJobs.retryAlbum(failedJob, plan);
            if ("running" in outcome) return res.json(deduplicated(outcome.running));
            if ("alreadyRetried" in outcome) return res.status(409).json({ error: ALREADY_RETRIED });
            if ("refused" in outcome) return res.status(400).json({ error: outcome.refused });
            const newJobRecord = outcome.replacement;

            // Every source in the user's order gets the album, as a first download does; the job shows how it goes.
            const fail = (message: string) =>
                downloadJobs.fail([newJobRecord], message).catch((failError) => logger.error(`[Retry] Could not fail job ${newJobRecord.id}:`, failError));
            const { acquisitionService } = await import("../services/acquisitionService");
            const album = { artistName, albumTitle, mbid: targetMbid };
            // A week's album is worked under its week's stop; a replacement settled before its turn never starts.
            const acquired = failedJob.discoveryBatchId
                ? (await import("../services/discoverWeekly")).discoverWeeklyService.retryWeekAlbum(
                      { id: newJobRecord.id, userId: req.user!.id, discoveryBatchId: failedJob.discoveryBatchId }, album)
                : acquisitionService.acquireAlbum(album, {
                      userId: req.user!.id,
                      existingJobId: newJobRecord.id,
                      stillOpen: () => downloadJobs.stillActive(newJobRecord.id),
                  });
            void acquired
                .then((result) => {
                    if (result?.stopped) return;
                    if (!result?.success) return fail(result?.error || "Download failed");
                })
                .catch((error: any) => {
                    logger.error(`[Retry] Could not acquire job ${newJobRecord.id}:`, error);
                    return fail(failureReason(error));
                });

            res.json({ success: true, newJobId: newJobRecord.id });
        } catch (error: any) {
            logger.error("Error retrying download:", error);
            res.status(500).json({ error: "Failed to retry download" });
        }
    }
);

export default router;
