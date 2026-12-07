/**
 * Lidarr webhook events, stored before processing so they survive restarts and
 * can be replayed.
 */

import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import * as crypto from "crypto";

interface WebhookEventPayload {
    eventType: string;
    [key: string]: any;
}

export interface StoredWebhookEvent {
    id: string;
    eventId: string;
    source: string;
    eventType: string;
    payload: WebhookEventPayload;
    processed: boolean;
    processedAt: Date | null;
    correlationId: string | null;
    error: string | null;
    retryCount: number;
    createdAt: Date;
}

/**
 * A grab's event id. With the time Lidarr's history gives it, two grabs of one hash are two events, live and from
 * history alike; without, the one id every grab of the hash shared before ids carried a time.
 */
export const lidarrGrabEventId = (downloadId: string, at?: Date) =>
    `lidarr-Grab-${downloadId}${at ? `-${at.toISOString()}` : ""}`;

// How far an undated grab row's arrival may sit from the history date of the grab it stands for. The live route
// falls back to the undated id by the same bound, so the two cannot drift apart.
export const GRAB_ARRIVAL_SLACK_MS = 2 * 60 * 1000;

class WebhookEventStore {
    /**
     * Stores an event once per eventId. `created` is false when the event was
     * already stored, so only its first arrival is processed.
     */
    async storeEvent(
        source: string,
        eventType: string,
        payload: WebhookEventPayload,
        eventId?: string
    ): Promise<{ event: StoredWebhookEvent; created: boolean }> {
        const generatedEventId = eventId || this.generateEventId(source, payload);

        const { count } = await prisma.webhookEvent.createMany({
            data: [{ eventId: generatedEventId, source, eventType, payload }],
            skipDuplicates: true,
        });
        const event = await prisma.webhookEvent.findUniqueOrThrow({ where: { eventId: generatedEventId } });
        if (count === 0) {
            logger.debug(`[WEBHOOK-STORE] Duplicate event ignored: ${generatedEventId}`);
            return { event: event as StoredWebhookEvent, created: false };
        }
        logger.debug(`[WEBHOOK-STORE] Stored ${source} event: ${eventType} (${event.id})`);
        return { event: event as StoredWebhookEvent, created: true };
    }

    /** Whether an event is already stored, under the id `storeEvent` would give it. */
    async isStored(source: string, payload: WebhookEventPayload): Promise<boolean> {
        const eventId = this.generateEventId(source, payload);
        return (await prisma.webhookEvent.count({ where: { eventId } })) > 0;
    }

    /**
     * Whether the grab of `downloadId` that Lidarr recorded at `at` is stored: under its dated id, or under the undated
     * id of a grab stored before ids carried the time or without a history date to read, which stands for it when it
     * arrived within `GRAB_ARRIVAL_SLACK_MS` of `at` or names `at` as its `heardAt`.
     */
    async grabStored(downloadId: string, at: Date): Promise<boolean> {
        const undatedId = lidarrGrabEventId(downloadId);
        const rows = await prisma.webhookEvent.findMany({
            where: { eventId: { in: [undatedId, lidarrGrabEventId(downloadId, at)] } },
            select: { eventId: true, createdAt: true, payload: true },
        });
        return rows.some((row) => {
            if (row.eventId !== undatedId) return true;
            const heardAt = new Date((row.payload as WebhookEventPayload | null)?.heardAt);
            return Math.abs(row.createdAt.getTime() - at.getTime()) <= GRAB_ARRIVAL_SLACK_MS || heardAt.getTime() === at.getTime();
        });
    }

    /** Marks an event processed. */
    async markProcessed(
        eventId: string,
        correlationId?: string
    ): Promise<void> {
        await prisma.webhookEvent.update({
            where: { id: eventId },
            data: {
                processed: true,
                processedAt: new Date(),
                correlationId: correlationId || undefined,
            },
        });

        logger.debug(`[WEBHOOK-STORE] Marked processed: ${eventId}`);
    }

    /** Marks an event failed, storing the error and counting a retry. */
    async markFailed(
        eventId: string,
        error: string
    ): Promise<void> {
        await prisma.webhookEvent.update({
            where: { id: eventId },
            data: {
                error,
                retryCount: {
                    increment: 1,
                },
            },
        });

        logger.debug(`[WEBHOOK-STORE] Marked failed: ${eventId} - ${error}`);
    }

    /**
     * Unprocessed events under the retry cap, skipping those stored in the
     * last `minAgeMs` (still being processed by the route that stored them).
     */
    async getUnprocessedEvents(
        source?: string,
        maxRetries: number = 3,
        minAgeMs: number = 0
    ): Promise<StoredWebhookEvent[]> {
        const events = await prisma.webhookEvent.findMany({
            where: {
                processed: false,
                retryCount: {
                    lt: maxRetries,
                },
                createdAt: { lte: new Date(Date.now() - minAgeMs) },
                ...(source && { source }),
            },
            orderBy: {
                createdAt: 'asc',
            },
        });

        return events as StoredWebhookEvent[];
    }

    /**
     * The event's id: for Lidarr its type and download id, plus the album for an import event (Lidarr sends one per
     * album a download carries); anything else by a hash of its payload.
     */
    private generateEventId(source: string, payload: WebhookEventPayload): string {
        if (source === 'lidarr' && payload.downloadId) {
            const album = payload.eventType === "Download" || payload.eventType === "ImportFailure" ? payload.album?.id : undefined;
            return `${source}-${payload.eventType}-${payload.downloadId}${album ? `-${album}` : ""}`;
        }

        const payloadStr = JSON.stringify(payload);
        const hash = crypto.createHash('sha256').update(payloadStr).digest('hex');
        return `${source}-${hash.substring(0, 16)}`;
    }

    /**
     * Delete events older than `daysToKeep`, including those that ran out of
     * retries: by then the download sweeps have settled their jobs.
     */
    async cleanupOldEvents(daysToKeep: number = 30): Promise<number> {
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

        const result = await prisma.webhookEvent.deleteMany({
            where: { createdAt: { lt: cutoffDate } },
        });

        if (result.count > 0) {
            logger.info(`[WEBHOOK-STORE] Cleaned up ${result.count} old events`);
        }

        return result.count;
    }
}

export const webhookEventStore = new WebhookEventStore();
