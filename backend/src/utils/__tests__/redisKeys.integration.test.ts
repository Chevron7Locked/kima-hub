/** The scan-and-delete helper against the real Redis: it finds every match across cursor pages and drops them. */
import { redisClient, waitForRedisReady } from "../redis";
import { dropKeysMatching, scanKeys } from "../redisKeys";

// The tests push thousands of keys through the real Redis one SET at a time; that blows Jest's 5-s default on a
// loaded host while passing alone (ticket 153).
jest.setTimeout(30_000);

const P = "zz-rk";
const fill = async (n: number, prefix: string) => {
    for (let i = 0; i < n; i++) await redisClient.set(`${prefix}${i}`, "1");
};
const left = (pattern: string) => redisClient.keys(pattern);

beforeAll(() => waitForRedisReady());
afterEach(async () => {
    jest.restoreAllMocks();
    const keys = await redisClient.keys(`${P}*`);
    if (keys.length) await redisClient.del(...keys);
});

describe("scanKeys", () => {
    it("finds every key of a pattern across many cursor pages, once each, and no others", async () => {
        await fill(1500, `${P}:a:`);
        await fill(3, `${P}:b:`);
        const keys = await scanKeys(redisClient, `${P}:a:*`);
        expect(keys).toHaveLength(1500);
        expect(new Set(keys).size).toBe(1500);
        expect(keys.every((k) => k.startsWith(`${P}:a:`))).toBe(true);
    });

    it("drops the keys a filter refuses", async () => {
        await fill(10, `${P}:c:`);
        const keys = await scanKeys(redisClient, `${P}:c:*`, (k) => Number(k.slice(`${P}:c:`.length)) % 2 === 0);
        expect(keys.sort()).toEqual([0, 2, 4, 6, 8].map((i) => `${P}:c:${i}`).sort());
    });

    it("answers an empty list when nothing matches", async () => {
        expect(await scanKeys(redisClient, `${P}:none:*`)).toEqual([]);
    });
});

describe("dropKeysMatching", () => {
    it("deletes the keys of every pattern and says how many went", async () => {
        await fill(700, `${P}:d:`);
        await fill(5, `${P}:e:`);
        await fill(4, `${P}:keep:`);
        expect(await dropKeysMatching(redisClient, [`${P}:d:*`, `${P}:e:*`])).toBe(705);
        expect(await left(`${P}:d:*`)).toEqual([]);
        expect(await left(`${P}:e:*`)).toEqual([]);
        expect(await left(`${P}:keep:*`)).toHaveLength(4);
    });

    it("deletes only the keys a filter keeps", async () => {
        await fill(6, `${P}:f:`);
        expect(await dropKeysMatching(redisClient, `${P}:f:*`, (k) => !k.endsWith("3"))).toBe(5);
        expect(await left(`${P}:f:*`)).toEqual([`${P}:f:3`]);
    });

    it("counts a key once when two patterns both match it", async () => {
        await fill(12, `${P}:h:`);
        expect(await dropKeysMatching(redisClient, [`${P}:h:*`, `${P}:h:1*`])).toBe(12);
        expect(await left(`${P}:h:*`)).toEqual([]);
    });

    it("sends no delete when nothing matches", async () => {
        const del = jest.spyOn(redisClient, "del");
        expect(await dropKeysMatching(redisClient, `${P}:none:*`)).toBe(0);
        expect(del).not.toHaveBeenCalled();
    });

    it("never sends one oversized delete", async () => {
        await fill(1200, `${P}:g:`);
        const del = jest.spyOn(redisClient, "del");
        await dropKeysMatching(redisClient, `${P}:g:*`);
        expect(del.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(Math.max(...del.mock.calls.map((c) => c.length))).toBeLessThanOrEqual(500);
    });
});
