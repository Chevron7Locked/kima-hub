/**
 * Users who failed too often are left out of a search's results: Redis is read once for every distinct user among the
 * results, not once per file. Runs against the real Redis.
 */
import { redisClient, waitForRedisReady } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { soulseekService, type SearchResult } from "../soulseek";

const keyOf = (user: string) => `soulseek:failed-user:${user}`;
const users = ["blocked-user", "once-failed-user", "clean-user"];
const file = (user: string, n: number): SearchResult => ({
    user, file: `Music/Radiohead/OK Computer/0${n} Airbag.flac`, size: 30 * 1024 * 1024, slots: true, bitrate: 320, speed: 1_000_000,
});
const rank = (results: SearchResult[]) =>
    (soulseekService as unknown as {
        rankAllResults(r: SearchResult[], a: string, t: string): Promise<Array<{ username: string }>>;
    }).rankAllResults(results, "Radiohead", "Airbag");

beforeAll(() => waitForRedisReady());
beforeEach(async () => {
    await redisClient.del(...users.map(keyOf));
    for (let i = 0; i < 3; i++) await soulseekService.markUserFailed("blocked-user");
    await soulseekService.markUserFailed("once-failed-user");
});
afterEach(async () => {
    jest.restoreAllMocks();
    await redisClient.del(...users.map(keyOf));
});
afterAll(() => closeClient(redisClient));

describe("blockedUsersAmong", () => {
    it("names only the users at the failure limit", async () => {
        expect(await soulseekService.blockedUsersAmong(users)).toEqual(new Set(["blocked-user"]));
    });

    it("reads each distinct user once, in one Redis call", async () => {
        const mget = jest.spyOn(redisClient, "mget");
        const get = jest.spyOn(redisClient, "get");

        await soulseekService.blockedUsersAmong(["blocked-user", "clean-user", "blocked-user", "clean-user"]);

        expect(mget).toHaveBeenCalledTimes(1);
        expect(mget).toHaveBeenCalledWith([keyOf("blocked-user"), keyOf("clean-user")]);
        expect(get).not.toHaveBeenCalled();
    });

    it("asks Redis nothing for no users", async () => {
        const mget = jest.spyOn(redisClient, "mget");
        expect(await soulseekService.blockedUsersAmong([])).toEqual(new Set());
        expect(mget).not.toHaveBeenCalled();
    });

    it("skips a record that is not JSON and still reads the others", async () => {
        await redisClient.set(keyOf("clean-user"), "not json");
        expect(await soulseekService.blockedUsersAmong(users)).toEqual(new Set(["blocked-user"]));
    });

    it("blocks nobody when Redis cannot be read", async () => {
        const mget = jest.spyOn(redisClient, "mget").mockRejectedValue(new Error("redis down"));
        expect(await soulseekService.blockedUsersAmong(users)).toEqual(new Set());
        expect(mget).toHaveBeenCalledTimes(1);
    });
});

describe("counting a user's failures", () => {
    const record = async (user: string) => JSON.parse((await redisClient.get(keyOf(user)))!);

    it("counts every one of several failures that land together", async () => {
        await redisClient.del(keyOf("clean-user"));

        await Promise.all(Array.from({ length: 10 }, () => soulseekService.markUserFailed("clean-user")));

        expect((await record("clean-user")).failures).toBe(10);
        expect(await redisClient.ttl(keyOf("clean-user"))).toBeGreaterThan(0);
    });

    it("keeps counting from a stored record, with its 24 h expiry renewed", async () => {
        await soulseekService.markUserFailed("once-failed-user");

        expect((await record("once-failed-user")).failures).toBe(2);
        expect(await redisClient.ttl(keyOf("once-failed-user"))).toBeGreaterThan(23 * 60 * 60);
    });

    it("starts the count again from a record that is not JSON", async () => {
        await redisClient.set(keyOf("clean-user"), "not json");

        await soulseekService.markUserFailed("clean-user");

        expect((await record("clean-user")).failures).toBe(1);
        await soulseekService.markUserFailed("clean-user");
        await soulseekService.markUserFailed("clean-user");
        expect(await soulseekService.blockedUsersAmong(["clean-user"])).toEqual(new Set(["clean-user"]));
    });

    it("starts the count again from a record whose failures is not a number", async () => {
        await redisClient.set(keyOf("clean-user"), JSON.stringify({ failures: "many" }));

        await soulseekService.markUserFailed("clean-user");

        expect((await record("clean-user")).failures).toBe(1);
    });
});

describe("ranking results", () => {
    it("drops every file of a blocked user with one Redis read for all the files", async () => {
        const get = jest.spyOn(redisClient, "get");
        const mget = jest.spyOn(redisClient, "mget");

        const ranked = await rank([1, 2, 3, 4].flatMap((n) => users.map((user) => file(user, n))));

        expect(ranked.map((r) => r.username)).not.toContain("blocked-user");
        expect(ranked).toHaveLength(8);
        expect(mget).toHaveBeenCalledTimes(1);
        expect(get).not.toHaveBeenCalled();
    });
});
