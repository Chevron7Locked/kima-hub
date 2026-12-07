/**
 * Lidarr's history, read two ways so an event is handled once however it reached Kima. `recoverMissedEvents` stores
 * each history record whose webhook never arrived as the payload Lidarr would have sent. `liveEventId` names the id a
 * webhook arriving now is stored under, the same one recovery gives that event. Both id an event by its history date,
 * so a grab of a hash seen before, and the import or failure that follows it, is a new event; records within 5 s of
 * each other are one event (a bundle's grab is a record per album). A recovered grab carries its date as `heardAt`, so
 * a removal Kima made after Lidarr grabbed it is judged to have come after the grab.
 */

import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import * as downloadJobs from "./downloads/jobs";
import { getHistorySince, getImportedFiles, lidarrService } from "./lidarr";
import { EVENT_ARRIVAL_SLACK_MS, lidarrEventAlbum, lidarrEventId, webhookEventStore } from "./webhookEventStore";
import type { WebhookEventPayload } from "./webhookEventStore";
import { processStoredEvent } from "./webhookHandlers";
import type { LidarrHistoryRecord } from "../types/lidarr";

const LOOKBACK_FLOOR_MS = 7 * 24 * 60 * 60 * 1000;
const OVERLAP_MS = 10 * 60 * 1000;
// A bundle's grab is written as one history record per album, a moment apart at most; further apart is another one.
const SAME_EVENT_MS = 5 * 1000;

// Lidarr's EntityHistoryEventType and the webhook event it sends for it.
const HISTORY_EVENTS = [
    { historyType: 1, eventType: "Grab" },
    { historyType: 8, eventType: "Download" },
    { historyType: 4, eventType: "DownloadFailure" },
    { historyType: 7, eventType: "ImportFailure" },
];

/** When each event was recorded, oldest first: records within moments of the last are one, at its first date. */
function eventStarts(dates: string[]): Date[] {
    const times = dates.map((date) => new Date(date)).filter((time) => !isNaN(time.getTime()));
    times.sort((a, b) => a.getTime() - b.getTime());
    const starts: Date[] = [];
    let last = -Infinity;
    for (const time of times) {
        if (time.getTime() - last > SAME_EVENT_MS) starts.push(time);
        last = time.getTime();
    }
    return starts;
}

/**
 * The event id a webhook arriving now is stored under: the dated id of the newest record Lidarr's history holds for it
 * from the last moments, by Lidarr's own clock. Otherwise, or when history cannot be read, undefined: the event takes
 * the undated id, and a later recovery matches it by its arrival.
 */
export async function liveEventId(payload: WebhookEventPayload): Promise<string | undefined> {
    const historyType = HISTORY_EVENTS.find((e) => e.eventType === payload.eventType)?.historyType;
    if (historyType === undefined || typeof payload.downloadId !== "string" || !payload.downloadId) return undefined;
    try {
        const { dates, skewMs } = await lidarrService.historyDates(payload.downloadId, historyType, lidarrEventAlbum(payload));
        const newest = eventStarts(dates).pop();
        if (newest && Math.abs(Date.now() + skewMs - newest.getTime()) <= EVENT_ARRIVAL_SLACK_MS) {
            return lidarrEventId(payload, newest);
        }
    } catch (error) {
        logger.debug(`[WEBHOOK] ${payload.eventType} history unreadable for ${payload.downloadId}: ${error instanceof Error ? error.message : error}`);
    }
    return undefined;
}

const albumOf = (record: LidarrHistoryRecord) =>
    record.album && { id: record.album.id, mbId: record.album.foreignAlbumId, title: record.album.title };

/** `sameDownload`: a grab's records for every album it covers, or an import's per-file records. */
function toWebhookPayload(
    eventType: string,
    record: LidarrHistoryRecord,
    sameDownload: LidarrHistoryRecord[],
    heardAt?: Date
) {
    const base = {
        eventType,
        downloadId: record.downloadId,
        artist: record.artist && { name: record.artist.artistName },
    };
    if (eventType === "Grab") {
        const albums = new Map(sameDownload.map((grab) => [grab.albumId, albumOf(grab)]));
        // When Lidarr grabbed it, which is when Kima counts the grab as heard (`heardAtOf`).
        return {
            ...base,
            ...(heardAt && { heardAt: heardAt.toISOString() }),
            albums: [...albums.values()].filter(Boolean),
            release: { releaseTitle: record.sourceTitle },
        };
    }
    if (eventType === "Download") {
        const trackFiles = sameDownload.filter((f) => f.albumId === record.albumId).map((f) => ({ path: f.data?.importedPath }));
        return { ...base, album: albumOf(record), trackFiles };
    }
    return { ...base, album: albumOf(record), ...(record.data?.message && { message: record.data.message }) };
}

/**
 * Reads Lidarr history from 10 minutes before the newest stored event (or the oldest active download, if earlier; at
 * most 7 days back) and handles each unseen record in the order Lidarr wrote them. Returns how many were new and
 * processed. Once shutdown has begun it stops at the next event, which stays stored and unprocessed for the next start.
 */
export async function recoverMissedEvents(lidarrUrl: string, apiKey: string): Promise<number> {
    const now = Date.now();
    const newest = await prisma.webhookEvent.findFirst({
        where: { source: "lidarr" },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
    });
    const oldestActive = await prisma.downloadJob.findFirst({
        where: { status: { in: downloadJobs.ACTIVE_STATUSES } },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
    });
    const floor = now - LOOKBACK_FLOOR_MS;
    const fromEvents = (newest?.createdAt.getTime() ?? floor) - OVERLAP_MS;
    const since = new Date(Math.max(floor, Math.min(fromEvents, oldestActive?.createdAt.getTime() ?? fromEvents)));

    const missed: { eventType: string; record: LidarrHistoryRecord }[] = [];
    for (const { historyType, eventType } of HISTORY_EVENTS) {
        const records = await getHistorySince(lidarrUrl, apiKey, since, historyType);
        for (const record of records) {
            if (record.downloadId) missed.push({ eventType, record });
        }
    }
    missed.sort((a, b) => a.record.id - b.record.id);

    // A bundle's grab is one webhook listing every album, and one history record per album. A finished download is
    // recorded against every album it was grabbed for, files or not, where the webhook comes only for an album that
    // got files; Lidarr's per-file records say which did. One event is the records of its type for a download (for an
    // import event, its album) within moments.
    const eventKey = (eventType: string, record: LidarrHistoryRecord) =>
        `${eventType}|${record.downloadId}|${lidarrEventAlbum({ eventType, album: albumOf(record) }) ?? ""}`;
    const dates = new Map<string, string[]>();
    for (const { eventType, record } of missed) {
        const key = eventKey(eventType, record);
        dates.set(key, [...(dates.get(key) ?? []), record.date]);
    }
    const starts = new Map([...dates].map(([key, list]) => [key, eventStarts(list)]));
    const startOf = (eventType: string, record: LidarrHistoryRecord) =>
        starts.get(eventKey(eventType, record))!.filter((start) => start.getTime() <= new Date(record.date).getTime()).pop();
    const grabKey = (downloadId: string, start?: Date) => `${downloadId}|${start?.toISOString()}`;
    const grabs = new Map<string, LidarrHistoryRecord[]>();
    for (const { eventType, record } of missed) {
        if (eventType !== "Grab") continue;
        const key = grabKey(record.downloadId!, startOf(eventType, record));
        grabs.set(key, [...(grabs.get(key) ?? []), record]);
    }
    const imported = new Map<string, LidarrHistoryRecord[]>();

    let recovered = 0;
    for (const { eventType, record } of missed) {
        const id = record.downloadId!;
        const at = startOf(eventType, record);
        if (await webhookEventStore.lidarrEventStored(toWebhookPayload(eventType, record, []), at)) continue;
        if (eventType === "Download" && !imported.has(id)) imported.set(id, await getImportedFiles(lidarrUrl, apiKey, id));
        const sameDownload = eventType === "Grab" ? grabs.get(grabKey(id, at)) : imported.get(id);
        const payload = toWebhookPayload(eventType, record, sameDownload ?? [], eventType === "Grab" ? at : undefined);
        const { event, created } = await webhookEventStore.storeEvent(
            "lidarr", eventType, payload, at && lidarrEventId(payload, at)
        );
        if (!created) continue;
        if (!(await processStoredEvent(event))) break;
        recovered++;
    }
    return recovered;
}
