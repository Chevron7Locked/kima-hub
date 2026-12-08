/**
 * Watches Lidarr itself. Lidarr's own health list stays empty while its
 * database is corrupt, so this reads its status and its error log instead.
 * While Lidarr is unhealthy the "lidarr" source is paused: downloads wait and
 * the queue sweeps stand still. Admins get one alert, cleared on recovery.
 * A refused API key is a setting, not an outage: it pauses nothing (and frees a pause an
 * outage left), downloads fail at once with it, and admins get one alert until the key works.
 * A healthy check also repairs the webhook link when its secret is unreadable.
 */

import { logger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";
import { sourcePauseController } from "./sourcePauseController";
import { notificationService } from "./notificationService";
import { createLidarrClient, isKeyRefused, isLidarrConfigured, isNotLidarrsReply } from "./lidarrClient";
import { configureLidarrWebhook } from "./lidarrWebhookSetup";
import { AcquisitionErrorType, lidarrFailureLabel, lidarrService, outageDetail } from "./lidarr";
import { simpleDownloadManager } from "./simpleDownloadManager";

const LIDARR_UNHEALTHY = "LIDARR_UNHEALTHY";
const ALERT_KEY = "lidarr-health";
const KEY_REFUSED = lidarrFailureLabel(AcquisitionErrorType.LIDARR_KEY_REFUSED);
const SECRET_REFUSED_KEY = "lidarr-secret-refused";
const CHECK_INTERVAL_MS = 60_000;
const BACKOFF_MS = [1, 2, 5, 15].map((minutes) => minutes * 60_000);
// Backoff starts over once Lidarr has stayed healthy this long.
const STABLE_MS = 15 * 60_000;
const DATABASE_ERROR = /malformed|database is locked|disk I\/O/i;

interface LidarrHealthState {
    status: "ok" | "unhealthy" | "keyRefused" | "off";
    reason?: string;
    since: Date;
}

interface LidarrLogRecord {
    time: string;
    message?: string;
    exception?: string;
}

class LidarrHealthMonitor {
    private timer?: NodeJS.Timeout;
    private started = false;
    private checking = false;
    private failures = 0;
    private healthySince?: number;
    private logSeenUntil = Date.now() - CHECK_INTERVAL_MS * 10;
    private state: LidarrHealthState = { status: "off", since: new Date() };
    // This Lidarr did not keep a new secret, so asking it again each check would change nothing.
    private secretRefused = false;
    private stopListening?: () => void;

    start(): void {
        if (this.started) return;
        this.started = true;
        this.stopListening = lidarrService.onOutage(() => this.reportFailure());
        this.schedule(0);
    }

    stop(): void {
        this.started = false;
        this.stopListening?.();
        this.stopListening = undefined;
        clearTimeout(this.timer);
    }

    getState(): LidarrHealthState {
        return this.state;
    }

    /** A request to Lidarr failed: check now instead of at the next cycle. */
    reportFailure(): void {
        if (this.started && this.state.status === "ok" && !this.checking) this.schedule(0);
    }

    /** Runs one check and returns the delay before the next. */
    async check(): Promise<number> {
        if (this.checking) return CHECK_INTERVAL_MS;
        this.checking = true;
        let delay = CHECK_INTERVAL_MS;
        try {
            const settings = await getSystemSettings();
            if (!isLidarrConfigured(settings)) {
                await this.recover("off");
                await simpleDownloadManager.failHeldDownloads();
                return delay;
            }
            const fault = await this.probe(settings.lidarrUrl, settings.lidarrApiKey);
            if (fault?.keyRefused) {
                await this.refuseKey();
                // Jobs held through an earlier outage start again and fail at once with the refusal.
                await simpleDownloadManager.resumeHeldDownloads();
            } else if (fault) {
                delay = await this.degrade(fault.reason, fault.shown);
            } else {
                await this.recover("ok");
                await simpleDownloadManager.resumeHeldDownloads();
                await this.repairWebhook(settings);
            }
        } catch (error: any) {
            logger.error("[LIDARR-HEALTH] Check failed:", error.message);
        } finally {
            this.checking = false;
            if (this.started) this.schedule(delay);
        }
        return delay;
    }

    /** Gives Lidarr a new secret when Kima can no longer read the stored one. A failure waits for a later check. */
    private async repairWebhook(settings: {
        lidarrUrl: string;
        lidarrApiKey: string;
        unreadableFields: string[];
    }): Promise<void> {
        if (!settings.unreadableFields.includes("lidarrWebhookSecret")) {
            // Every check, not only when this process sent the notice: it outlives a restart.
            await notificationService.resolve(SECRET_REFUSED_KEY);
            this.secretRefused = false;
            return;
        }
        if (this.secretRefused) return;
        try {
            if (await configureLidarrWebhook(settings.lidarrUrl, settings.lidarrApiKey)) {
                logger.info("[LIDARR-HEALTH] Webhook secret could not be read, so Lidarr has a new one");
                await notificationService.resolve(SECRET_REFUSED_KEY);
                return;
            }
            this.secretRefused = true;
            await notificationService.notifyAdmins({
                type: "error",
                title: "Lidarr did not keep its webhook secret",
                message:
                    "Kima could not read the old secret and Lidarr would not keep a new one, so Lidarr's events are refused. Finished downloads are still noticed on the two-minute check. Update Lidarr, then save the Lidarr settings.",
                metadata: { href: "/settings/sources#lidarr" },
                groupKey: SECRET_REFUSED_KEY,
                renotify: true,
            });
        } catch (error: any) {
            logger.warn(`[LIDARR-HEALTH] Could not give Lidarr a new webhook secret: ${error.message}`);
        }
    }

    /** Why Lidarr is unhealthy, or null when it is fine. `shown` is the reason without raw error text, for jobs. */
    private async probe(
        url: string,
        apiKey: string
    ): Promise<{ reason: string; shown: string; keyRefused?: true } | null> {
        const client = createLidarrClient(url, apiKey, 10_000);
        let records: LidarrLogRecord[];
        try {
            await client.get("/api/v1/system/status");
            const { data } = await client.get("/api/v1/log", {
                params: { page: 1, pageSize: 20, sortKey: "time", sortDirection: "descending", level: "error" },
            });
            records = data.records ?? [];
        } catch (error: any) {
            if (isKeyRefused(error)) return { reason: KEY_REFUSED, shown: KEY_REFUSED, keyRefused: true };
            if (isNotLidarrsReply(error)) return { reason: error.message, shown: error.message };
            if (error.response) {
                const reason = `Lidarr answered ${error.response.status}`;
                return { reason, shown: reason };
            }
            return {
                reason: `Lidarr did not answer: ${error.message}`,
                shown: `Lidarr did not answer${outageDetail(error)}`,
            };
        }

        const unseen = records.filter((r) => Date.parse(r.time) > this.logSeenUntil);
        this.logSeenUntil = Math.max(this.logSeenUntil, ...unseen.map((r) => Date.parse(r.time)));
        const dbError = unseen.find((r) => DATABASE_ERROR.test(`${r.message} ${r.exception ?? ""}`));
        return dbError
            ? { reason: `Lidarr's database is failing: ${dbError.message}`, shown: "Lidarr's database is failing" }
            : null;
    }

    private async degrade(reason: string, shown: string): Promise<number> {
        if (this.healthySince && Date.now() - this.healthySince >= STABLE_MS) this.failures = 0;
        this.healthySince = undefined;
        const delay = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
        this.failures++;

        await sourcePauseController.pause("lidarr", {
            until: new Date(Date.now() + delay + CHECK_INTERVAL_MS),
            code: LIDARR_UNHEALTHY,
            message: shown,
        });
        if (this.state.status !== "unhealthy") {
            logger.warn(`[LIDARR-HEALTH] ${reason}; pausing downloads`);
            this.state = { status: "unhealthy", reason, since: new Date() };
            await this.alertAdmins(reason);
        }
        return delay;
    }

    /** A refused API key: the source is not paused (a pause an outage left is freed), and admins are told once. */
    private async refuseKey(): Promise<void> {
        this.healthySince = undefined;
        await sourcePauseController.release("lidarr", LIDARR_UNHEALTHY);
        if (this.state.status === "keyRefused") return;
        logger.warn(`[LIDARR-HEALTH] ${KEY_REFUSED}; downloads fail until the key works`);
        this.state = { status: "keyRefused", reason: KEY_REFUSED, since: new Date() };
        await notificationService.notifyAdmins({
            type: "error",
            title: KEY_REFUSED,
            message: `${KEY_REFUSED}, so downloads through Lidarr fail until the key works. Update the Lidarr API key in the Lidarr settings.`,
            metadata: { href: "/settings/sources#lidarr" },
            groupKey: ALERT_KEY,
        });
    }

    private async recover(status: "ok" | "off"): Promise<void> {
        this.healthySince ??= Date.now();
        if (this.state.status === status) return;
        if (this.state.status === "unhealthy" || this.state.status === "keyRefused") logger.info("[LIDARR-HEALTH] Lidarr recovered; resuming downloads");
        // Also clears a pause and alert left by a run that stopped while Lidarr was unhealthy.
        await sourcePauseController.release("lidarr", LIDARR_UNHEALTHY);
        await notificationService.resolve(ALERT_KEY);
        this.state = { status, since: new Date() };
    }

    private async alertAdmins(reason: string): Promise<void> {
        await notificationService.notifyAdmins({
            type: "error",
            title: "Lidarr is unhealthy",
            message: `${reason}. Downloads are paused and resume when Lidarr recovers.`,
            metadata: { href: "/settings/sources#lidarr" },
            groupKey: ALERT_KEY,
        });
    }

    private schedule(delayMs: number): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.check(), delayMs);
    }
}

export const lidarrHealthMonitor = new LidarrHealthMonitor();
