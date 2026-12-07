/**
 * Lidarr webhook events, stored before processing so they survive restarts and
 * can be replayed.
 */

import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import * as crypto from "crypto";

export interface WebhookEventPayload {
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

/** The album an event's id names: Lidarr sends one Download or ImportFailure per album a download carries. */
export const lidarrEventAlbum = (payload: WebhookEventPayload): number | undefined =>
    payload.eventType === "Download" || payload.eventType === "ImportFailure" ? payload.album?.id : undefined;

/**
 * A Lidarr event's id: its type and download id, the album for an import event, and the time Lidarr's history gives
 * it. With the time, two grabs of one hash are two events, live and from history alike; without, the one id every
 * event of the download shared before ids carried a time, which a history read cannot date still gets.
 */
export const lidarrEventId = (payload: WebhookEventPayload, at?: Date) => {
    const album = lidarrEventAlbum(payload);
    return `lidarr-${payload.eventType}-${payload.downloadId}${album ? `-${album}` : ""}${at ? `-${at.toISOString()}` : ""}`;
};

// How far an undated row's arrival may sit from the history date of the event it stands for. The live route falls back
// to the undated id by the same bound, so the two cannot drift apart.
export const EVENT_ARRIVAL_SLACK_MS = 2 * 60 * 1000;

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

    /**
     * Whether the Lidarr event `payload` names is stored: under the id `storeEvent` would give it, or, given `at`, the
     * time Lidarr's history recorded it, under its dated id or under the undated id of an event stored before ids
     * carried the time or without a history date to read. That one stands for it when it arrived within
     * `EVENT_ARRIVAL_SLACK_MS` of `at` or names `at` as its `heardAt`.
     */
    async lidarrEventStored(payload: WebhookEventPayload, at?: Date): Promise<boolean> {
        const undatedId = lidarrEventId(payload);
        if (!at) return (await prisma.webhookEvent.count({ where: { eventId: undatedId } })) > 0;
        const rows = await prisma.webhookEvent.findMany({
            where: { eventId: { in: [undatedId, lidarrEventId(payload, at)] } },
            select: { eventId: true, createdAt: true, payload: true },
        });
        return rows.some((row) => {
            if (row.eventId !== undatedId) return true;
            const heardAt = new Date((row.payload as WebhookEventPayload | null)?.heardAt);
            return Math.abs(row.createdAt.getTime() - at.getTime()) <= EVENT_ARRIVAL_SLACK_MS || heardAt.getTime() === at.getTime();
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

    /** The event's id: a Lidarr event's undated `lidarrEventId`; anything else by a hash of its payload. */
    private generateEventId(source: string, payload: WebhookEventPayload): string {
        if (source === 'lidarr' && payload.downloadId) return lidarrEventId(payload);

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
