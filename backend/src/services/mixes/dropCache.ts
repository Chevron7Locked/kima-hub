import type { Redis } from "ioredis";
import { dependsOnMoods } from "./cacheKeys";
import { dropKeysMatching } from "../../utils/redisKeys";

/**
 * Drop the cached mixes so the next read rebuilds them; returns how many were dropped. With `moodsOnly`, only the keys
 * a mood change makes stale (cacheKeys.ts): the familiarity results and the energy band stay. The scan lock is kept.
 */
export async function dropCachedMixes(redis: Pick<Redis, "scan" | "del">, moodsOnly = false): Promise<number> {
    return dropKeysMatching(redis, "mixes:*", moodsOnly ? dependsOnMoods : undefined);
}
