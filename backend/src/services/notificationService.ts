import { isDeepStrictEqual } from "node:util";
import { prisma, Prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { eventBus } from "./eventBus";

type NotificationType =
    | "system"
    | "download_complete"
    | "download_failed"
    | "download_waiting"
    | "playlist_ready"
    | "import_complete"
    | "error";

interface CreateNotificationParams {
    userId: string;
    type: NotificationType;
    title: string;
    message?: string;
    metadata?: Record<string, any>;
    /** One row per user per key: a new alert replaces the old one, and an
     * identical repeat is dropped. */
    groupKey?: string;
    /** With a group key: an identical repeat still comes back unread. For outcomes
     * of something the user just did, where the repeat is the answer they wait for. */
    renotify?: boolean;
}

/** Stored data against new data as it would be stored. jsonb reorders keys, so text can't be compared. */
const sameData = (stored: unknown, next: CreateNotificationParams["metadata"]) =>
    isDeepStrictEqual(stored ?? null, JSON.parse(JSON.stringify(next ?? null)));

/** The one key a playlist import's failure notice is stored under, per user. */
export const importFailedGroupKey = (importJobId: string) => `import-failed:${importJobId}`;

/** The one key a person's failed Discover Weekly generation is stored under; their next made week resolves it. */
const DISCOVER_GENERATION_FAILED_GROUP_KEY = "discover-generation-failed";

class NotificationService {
    async create(params: CreateNotificationParams) {
        const { userId, type, title, message, metadata, groupKey, renotify } = params;

        let notification;
        if (groupKey) {
            const where = { userId_groupKey: { userId, groupKey } };
            const existing = await prisma.notification.findUnique({ where });
            const identical =
                existing &&
                existing.type === type &&
                existing.title === title &&
                existing.message === (message ?? null) &&
                sameData(existing.metadata, metadata);
            if (!renotify && identical) return existing;
            // A repeat shows what the new event says: with no data, the row stores none, never the last event's.
            const fields = { type, title, message: message ?? null, metadata: metadata ?? Prisma.DbNull };
            notification = await prisma.notification.upsert({
                where,
                create: { userId, groupKey, ...fields },
                update: { ...fields, read: false, cleared: false, createdAt: new Date() },
            });
        } else {
            notification = await prisma.notification.create({
                data: { userId, type, title, message, metadata },
            });
        }

        eventBus.emit({
            type: "notification",
            userId,
            payload: {
                id: notification.id,
                notificationType: type,
                title,
                message,
            },
        });

        logger.debug(
            `[NOTIFICATION] Created: ${type} - ${title} for user ${userId}`
        );
        return notification;
    }

    /**
     * The same alert for every admin it can reach, bar `except`, who has been told another way: one admin's failed row
     * is logged and the rest still get theirs.
     */
    async notifyAdmins(params: Omit<CreateNotificationParams, "userId">, { except }: { except?: string } = {}) {
        const admins = await prisma.user.findMany({
            where: { role: "admin", ...(except ? { id: { not: except } } : {}) },
            select: { id: true },
        });
        for (const admin of admins) {
            await this.create({ ...params, userId: admin.id }).catch((e) =>
                logger.error(`[NOTIFICATION] Could not alert admin ${admin.id} (${params.title}):`, e),
            );
        }
    }

    /** Delete one user's alert under a group key, leaving every other user's. */
    async resolveFor(userId: string, groupKey: string) {
        const row = await prisma.notification.findUnique({
            where: { userId_groupKey: { userId, groupKey } },
            select: { id: true },
        });
        if (!row) return;
        await prisma.notification.deleteMany({ where: { id: row.id } });
        eventBus.emit({ type: "notification:cleared", userId, payload: { id: row.id } });
    }

    /** Delete every user's alert under a group key, once its cause is gone. */
    async resolve(groupKey: string) {
        const rows = await prisma.notification.findMany({
            where: { groupKey },
            select: { id: true, userId: true },
        });
        if (rows.length === 0) return;
        await prisma.notification.deleteMany({ where: { groupKey } });
        for (const row of rows) {
            eventBus.emit({
                type: "notification:cleared",
                userId: row.userId,
                payload: { id: row.id },
            });
        }
    }

    /** Delete a user's rows under a key prefix beyond the newest `keep`. */
    async trimGroup(userId: string, keyPrefix: string, keep: number) {
        const stale = await prisma.notification.findMany({
            where: { userId, groupKey: { startsWith: keyPrefix } },
            orderBy: { createdAt: "desc" },
            skip: keep,
            select: { id: true },
        });
        if (stale.length === 0) return;
        await prisma.notification.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
        for (const row of stale) {
            eventBus.emit({ type: "notification:cleared", userId, payload: { id: row.id } });
        }
    }

    async getForUser(userId: string, includeRead = true) {
        return prisma.notification.findMany({
            where: {
                userId,
                cleared: false,
                ...(includeRead ? {} : { read: false }),
            },
            orderBy: { createdAt: "desc" },
            take: 100,
        });
    }

    async getUnreadCount(userId: string) {
        return prisma.notification.count({
            where: {
                userId,
                cleared: false,
                read: false,
            },
        });
    }

    async markAsRead(id: string, userId: string) {
        const result = await prisma.notification.updateMany({
            where: { id, userId },
            data: { read: true },
        });
        eventBus.emit({ type: "notification:read", userId, payload: { id } });
        return result;
    }

    async markAllAsRead(userId: string) {
        const result = await prisma.notification.updateMany({
            where: { userId, cleared: false },
            data: { read: true },
        });
        eventBus.emit({ type: "notification:read", userId, payload: {} });
        return result;
    }

    /** Clear a notification: hidden from the tray, kept in the database (trimGroup and resolve delete). */
    async clear(id: string, userId: string) {
        const result = await prisma.notification.updateMany({
            where: { id, userId },
            data: { cleared: true },
        });

        eventBus.emit({
            type: "notification:cleared",
            userId,
            payload: { id },
        });

        return result;
    }

    async clearAll(userId: string) {
        const result = await prisma.notification.updateMany({
            where: { userId },
            data: { cleared: true },
        });

        eventBus.emit({
            type: "notification:cleared",
            userId,
            payload: {},
        });

        return result;
    }
    // === Convenience methods for common notification types ===

    async notifyDownloadComplete(
        userId: string,
        subject: string,
        albumId?: string,
        artistId?: string
    ) {
        return this.create({
            userId,
            type: "download_complete",
            title: "Download Complete",
            message: `${subject} has been downloaded and added to your library`,
            metadata: { albumId, artistId },
        });
    }

    async notifyDownloadFailed(
        userId: string,
        subject: string,
        error?: string
    ) {
        return this.create({
            userId,
            type: "download_failed",
            title: "Download Failed",
            message: `Failed to download ${subject}${
                error ? `: ${error}` : ""
            }`,
            metadata: { subject, error },
        });
    }
    /** A download Lidarr is holding for the user to import or remove; a repeat for the same album replaces the row. */
    async notifyDownloadWaiting(userId: string, subject: string, reason: string) {
        return this.create({
            userId,
            type: "download_waiting",
            title: "Waiting in Lidarr",
            message: `${subject}: ${reason}. It is waiting in Lidarr's queue for you to import or remove.`,
            metadata: { subject, reason },
            groupKey: `download-waiting:${subject}`,
        });
    }

    async notifyImportComplete(
        userId: string,
        playlistName: string,
        playlistId: string,
        matchedTracks: number,
        totalTracks: number
    ) {
        const message = `"${playlistName}" imported with ${matchedTracks} of ${totalTracks} tracks`;

        return this.create({
            userId,
            type: "import_complete",
            title: "Import Complete",
            message,
            metadata: { playlistId, playlistName, matchedTracks, totalTracks },
        });
    }

    /**
     * A playlist import failed. One row per import: the import's own catch and the worker's failure handler both report
     * it.
     */
    async notifyImportFailed(userId: string, importJobId: string, playlistName: string, error: string, href = "/import/playlist") {
        return this.create({
            userId,
            type: "error",
            title: "Import failed",
            message: `"${playlistName}": ${error}`,
            metadata: { href },
            groupKey: importFailedGroupKey(importJobId),
        });
    }

    /**
     * A person's Discover Weekly generation failed for good; `reason` is written for them. Each failure re-tells,
     * unless `renotify` is false: then the same reason, already told, is not brought back to the tray.
     */
    async notifyDiscoverGenerationFailed(userId: string, reason: string, renotify = true) {
        return this.create({
            userId,
            type: "error",
            title: "Discover Weekly was not made",
            message: reason,
            metadata: { href: "/discover" },
            groupKey: DISCOVER_GENERATION_FAILED_GROUP_KEY,
            renotify,
        });
    }

    /** A later generation made its week: the person's failed-generation notice no longer applies. */
    async resolveDiscoverGenerationFailed(userId: string) {
        return this.resolveFor(userId, DISCOVER_GENERATION_FAILED_GROUP_KEY);
    }
}

export const notificationService = new NotificationService();
