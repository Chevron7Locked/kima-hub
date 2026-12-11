/**
 * The per-user taste version: a counter in Redis, bumped wherever this person's plays and likes
 * change. It goes into every smart playlist cache key, so a new play or like makes the next read
 * re-evaluate instead of serving the ids cached before it, and two people never share a version.
 * Redis is all it needs: it is not a fact about the person, only a way to notice a change. A bump
 * that cannot be written is logged and swallowed, because the play or like it follows is already
 * committed and must not fail; the cache's TTL then bounds how long an answer can be stale.
 */
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";

const tasteKey = (userId: string) => `smart-playlists:taste:${userId}`;

/** Records that this person's plays or likes changed. */
export async function bumpTasteVersion(userId: string): Promise<void> {
    try {
        await redisClient.incr(tasteKey(userId));
    } catch (error) {
        logger.error(`Failed to bump the taste version (${userId}):`, error);
    }
}

/** The version to key this person's cached answers by: 0 until something of theirs changed. */
export async function tasteVersion(userId: string): Promise<number> {
    try {
        return Number((await redisClient.get(tasteKey(userId))) ?? 0) || 0;
    } catch (error) {
        logger.error(`Failed to read the taste version (${userId}):`, error);
        return 0;
    }
}
