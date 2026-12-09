import type { Redis } from "ioredis";

const SCAN_COUNT = 500;
const DELETE_CHUNK = 500;

/** Every key matching a glob `pattern`, once each, read over all SCAN pages; `keep` drops the ones it refuses. */
export async function scanKeys(
    redis: Pick<Redis, "scan">,
    pattern: string,
    keep: (key: string) => boolean = () => true,
): Promise<string[]> {
    const found = new Set<string>();
    let cursor = "0";
    do {
        const [next, batch] = await redis.scan(cursor, "MATCH", pattern, "COUNT", SCAN_COUNT);
        cursor = next;
        for (const key of batch) if (keep(key)) found.add(key);
    } while (cursor !== "0");
    return [...found];
}

/** Delete every key matching any of the glob `patterns` (and `keep`, if given), in chunks; returns how many went. */
export async function dropKeysMatching(
    redis: Pick<Redis, "scan" | "del">,
    patterns: string | string[],
    keep?: (key: string) => boolean,
): Promise<number> {
    const keys = new Set<string>();
    for (const pattern of Array.isArray(patterns) ? patterns : [patterns]) {
        for (const key of await scanKeys(redis, pattern, keep)) keys.add(key);
    }
    const all = [...keys];
    for (let i = 0; i < all.length; i += DELETE_CHUNK) await redis.del(...all.slice(i, i + DELETE_CHUNK));
    return all.length;
}
