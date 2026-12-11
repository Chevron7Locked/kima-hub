/**
 * The smart playlist cache: the evaluated song ids of one playlist (or one preview) in Redis.
 *
 * A key carries everything the ids depend on: the owner, the playlist (or `preview`), when the
 * library last changed (services/libraryChanged.ts, which moves for every change a scan, a delete
 * or a person's edit makes to what is offered to play), the owner's taste version
 * (services/smartPlaylists/taste.ts, bumped where plays and likes are written), and a hash of the
 * rules, the sort and the limit. So a change to the library, to the rules or to the person's
 * listening all land on a different key by themselves, and only a delete needs the cache dropped:
 * `dropSegment`, one prefix scan of that playlist's keys. Two people never share a key, and every
 * key also expires on its own (TTL), so nothing can be served stale for longer than that.
 *
 * A cache that cannot be reached is logged and skipped: the answer falls through to the database,
 * and a cached answer is never taken for an authoritative one when the read failed.
 */
import { createHash } from "crypto";
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import type { SmartPlaylistSpec } from "./rules";

const KEY_PREFIX = "smart-playlists:ids";

/** How long one evaluation is served before it is computed again. */
const TTL_SECONDS = 300;

/** Where an evaluation is cached: one smart playlist's id, or `preview` for unsaved rules. */
export type CacheSegment = string;

/** The hash of what the ids were computed from: the rules, the sort and the limit, canonicalized. */
export function specHash(spec: SmartPlaylistSpec): string {
    return createHash("sha256")
        .update(JSON.stringify({ rules: spec.rules, sortField: spec.sortField, sortDir: spec.sortDir, limit: spec.limit }))
        .digest("hex");
}

function cacheKey(userId: string, segment: CacheSegment, libraryChangedAt: number, taste: number, hash: string): string {
    return `${KEY_PREFIX}:${userId}:${segment}:${libraryChangedAt}:${taste}:${hash}`;
}

/** The ids cached for this key, or null when there are none (a miss, a bad read, or a cache that is down). */
export async function readCachedIds(key: string): Promise<string[] | null> {
    try {
        const cached = await redisClient.get(key);
        if (cached === null) return null;
        const ids: unknown = JSON.parse(cached);
        return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : null;
    } catch (error) {
        logger.warn("Smart playlist cache read error:", error);
        return null;
    }
}

/** Keeps one evaluation's ids under this key until the TTL ends or a change moves the key. */
export async function writeCachedIds(key: string, ids: string[]): Promise<void> {
    try {
        await redisClient.setex(key, TTL_SECONDS, JSON.stringify(ids));
    } catch (error) {
        logger.warn("Smart playlist cache write error:", error);
    }
}

/**
 * Drops every cached evaluation of one playlist, whatever rules or sort it was computed from. One
 * prefix scan, so only the keys of this playlist and owner are dropped; a failure is logged and
 * leaves the TTL to end those keys, and never fails the delete that asked for it.
 */
export async function dropSegment(userId: string, segment: CacheSegment): Promise<void> {
    const pattern = `${KEY_PREFIX}:${userId}:${segment}:*`;
    try {
        let cursor = "0";
        do {
            const [next, keys] = await redisClient.scan(cursor, "MATCH", pattern, "COUNT", 200);
            cursor = next;
            if (keys.length > 0) await redisClient.del(...keys);
        } while (cursor !== "0");
    } catch (error) {
        logger.warn(`Smart playlist cache drop error (${pattern}):`, error);
    }
}

export { cacheKey };
