/**
 * Subsonic token login (`u`, `t`, `s`) over real HTTP and Postgres: `t = md5(appKey + s)` signs in as the person who
 * owns the key, as a key does. Account passwords never work with it, and wrong tokens count toward the Subsonic guess
 * limit.
 */
import crypto from "crypto";
import express from "express";
import request from "supertest";
import bcrypt from "bcrypt";
import { prisma } from "../../../utils/db";
import { createApiKey, hashApiKey, listApiKeys } from "../../../services/users/apiKeyStore";
import { passwordGuessSubject, subsonicGuesses } from "../../../services/users/guessLimits";
import { encrypt, isEncryptedFormat } from "../../../utils/encryption";

jest.mock("../../../workers/queues", () => ({
    scanQueue: {
        add: jest.fn().mockResolvedValue(undefined),
        getJobCounts: jest.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0 }),
    },
}));

import { subsonicRouter } from "../index";

jest.setTimeout(30_000);

const app = express();
app.use("/rest", subsonicRouter);

const PASSWORD = "correct horse battery staple";
const SALT = "c19b2d";
const md5 = (text: string) => crypto.createHash("md5").update(text).digest("hex");

let seq = 0;
async function mkUser(extra: Record<string, unknown> = {}) {
    seq += 1;
    return prisma.user.create({
        data: { username: `subtoken_${seq}`, passwordHash: await bcrypt.hash(PASSWORD, 4), ...extra },
    });
}

const ping = (query: Record<string, string>) =>
    request(app).get("/rest/ping.view").query({ f: "json", v: "1.16.1", c: "test", ...query });
const reply = (res: request.Response) => res.body["subsonic-response"];
const byToken = (u: string, key: string, s = SALT) => ping({ u, t: md5(key + s), s });
/** The one answer every token failure gets, so it tells no name, key or account apart. */
const TOKEN_FAILED = {
    code: 40,
    message: "Wrong username or app key. Token login needs an app key made in Kima 1.13.1 or later.",
};

/** How many wrong tries a subject has had counted, found by taking the rest until the limit refuses. */
function triesCounted(typedName: string, account: { id: string } | null): number {
    let left = 0;
    while (subsonicGuesses.take(passwordGuessSubject(typedName, account))) left++;
    return 20 - left;
}

async function wipe() {
    await prisma.user.deleteMany({ where: { username: { startsWith: "subtoken_" } } });
}

beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
});
beforeEach(wipe);
afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

describe("subsonic token login with an app key", () => {
    it("signs in as the key's owner when t is md5(key + s)", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");

        const res = await request(app)
            .get("/rest/getUser.view")
            .query({ u: user.username, t: md5(key + SALT), s: SALT, f: "json", v: "1.16.1", c: "test" });

        expect(reply(res).status).toBe("ok");
        expect(reply(res).user.username).toBe(user.username);
    });

    it("takes the token in upper-case hex too", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");

        const res = await ping({ u: user.username, t: md5(key + SALT).toUpperCase(), s: SALT });

        expect(reply(res).status).toBe("ok");
    });

    it("finds the key among several of that person's keys", async () => {
        const user = await mkUser();
        await createApiKey(user.id, "one");
        const { key } = await createApiKey(user.id, "two");
        await createApiKey(user.id, "three");

        expect(reply(await byToken(user.username, key)).status).toBe("ok");
    });

    it("accepts an account that has two-factor on, as a key does", async () => {
        const user = await mkUser({ twoFactorEnabled: true });
        const { key } = await createApiKey(user.id, "tempo");

        expect(reply(await byToken(user.username, key)).status).toBe("ok");
    });

    it("finds an account stored with padding by its stored or trimmed name", async () => {
        seq += 1;
        const stored = ` subtoken_padded_${seq}`;
        const user = await prisma.user.create({
            data: { username: stored, passwordHash: await bcrypt.hash(PASSWORD, 4) },
        });
        const { key } = await createApiKey(user.id, "tempo");

        expect(reply(await byToken(stored, key)).status).toBe("ok");
        expect(reply(await byToken(stored.trim(), key)).status).toBe("ok");
    });

    it("records the key as used", async () => {
        const user = await mkUser();
        const { id, key } = await createApiKey(user.id, "tempo");
        await prisma.apiKey.update({ where: { id }, data: { lastUsed: new Date(0) } });

        await byToken(user.username, key);

        // The write is not awaited by the request, so give it a moment.
        let lastUsed = 0;
        for (let i = 0; i < 20 && lastUsed === 0; i++) {
            lastUsed = (await prisma.apiKey.findUniqueOrThrow({ where: { id } })).lastUsed.getTime();
            if (lastUsed === 0) await new Promise((r) => setTimeout(r, 50));
        }
        expect(lastUsed).toBeGreaterThan(0);
    });

    it("does not count a right token", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");

        for (let i = 0; i < 25; i++) expect(reply(await byToken(user.username, key)).status).toBe("ok");

        expect(triesCounted(user.username, user)).toBe(0);
    });
});

describe("subsonic token login refusals", () => {
    it("answers 40, not 41, for a wrong token, and counts one wrong try", async () => {
        const user = await mkUser();
        await createApiKey(user.id, "tempo");

        const res = await ping({ u: user.username, t: md5("not the key" + SALT), s: SALT });

        expect(reply(res).status).toBe("failed");
        expect(reply(res).error).toEqual(TOKEN_FAILED);
        expect(triesCounted(user.username, user)).toBe(1);
    });

    it("does not count a try when reading the keys failed with an error", async () => {
        const user = await mkUser();
        await createApiKey(user.id, "tempo");
        const broken = jest.spyOn(prisma.apiKey, "findMany").mockRejectedValueOnce(new Error("database gone"));

        const res = await ping({ u: user.username, t: md5("not the key" + SALT), s: SALT });
        expect(broken).toHaveBeenCalledTimes(1);
        broken.mockRestore();

        expect(reply(res).error).toEqual({ code: 0, message: "Authentication error" });
        expect(triesCounted(user.username, user)).toBe(0);
    });

    it("answers a token that is not hex the same way", async () => {
        const user = await mkUser();
        await createApiKey(user.id, "tempo");

        const res = await ping({ u: user.username, t: "zz", s: SALT });

        expect(reply(res).error).toEqual(TOKEN_FAILED);
    });

    it("answers 40 for someone else's key under your own name", async () => {
        const owner = await mkUser();
        const claimant = await mkUser();
        const { key } = await createApiKey(owner.id, "theirs");

        expect(reply(await byToken(claimant.username, key)).error.code).toBe(40);
    });

    it("answers an unknown name as it answers a wrong token, and counts no try for it", async () => {
        seq += 1;
        const nobody = `subtoken_nobody_${seq}`;

        const res = await ping({ u: nobody, t: md5("x" + SALT), s: SALT });

        expect(reply(res).error).toEqual(TOKEN_FAILED);
        expect(triesCounted(nobody, null)).toBe(0);
    });

    it("answers 40 for a key made before the change, which has no readable copy, while p= and apiKey= still work", async () => {
        const user = await mkUser();
        const key = crypto.randomBytes(32).toString("hex");
        await prisma.apiKey.create({ data: { userId: user.id, name: "old", keyHash: hashApiKey(key) } });

        expect(reply(await byToken(user.username, key)).error.code).toBe(40);
        expect(triesCounted(user.username, user)).toBe(0);
        expect(reply(await ping({ u: user.username, p: key })).status).toBe("ok");
        expect(reply(await ping({ u: user.username, apiKey: key })).status).toBe("ok");
    });

    it("never takes the account password as a token", async () => {
        const user = await mkUser();
        await createApiKey(user.id, "tempo");

        expect(reply(await byToken(user.username, PASSWORD)).error.code).toBe(40);
        expect(reply(await ping({ u: user.username, t: PASSWORD, s: SALT })).error.code).toBe(40);
    });

    it("answers a missing parameter (10) for t without s, and counts nothing", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");

        const res = await ping({ u: user.username, t: md5(key + SALT) });

        expect(reply(res).error.code).toBe(10);
        expect(triesCounted(user.username, user)).toBe(0);
    });

    it("skips a copy the current key cannot read, leaves the row as it was, and still finds a readable one", async () => {
        const user = await mkUser();
        const unreadableKey = crypto.randomBytes(32).toString("hex");
        // A value in the encrypted format that this server's key cannot open: its authentication tag fails, so it
        // throws.
        const unreadable = encrypt(unreadableKey).slice(0, -4) + "AAAA";
        const row = await prisma.apiKey.create({
            data: { userId: user.id, name: "foreign", keyHash: hashApiKey(unreadableKey), keyEncrypted: unreadable },
        });
        const { key } = await createApiKey(user.id, "good");

        expect(reply(await byToken(user.username, unreadableKey)).error.code).toBe(40);
        expect(reply(await byToken(user.username, key)).status).toBe("ok");

        const after = await prisma.apiKey.findUniqueOrThrow({ where: { id: row.id } });
        expect(after.keyEncrypted).toBe(unreadable);
        expect(after.keyHash).toBe(hashApiKey(unreadableKey));
    });

    it("does not take md5 of an empty key from a row whose copy is an empty string", async () => {
        const user = await mkUser();
        await prisma.apiKey.create({
            data: { userId: user.id, name: "blank", keyHash: hashApiKey("blank-" + user.id), keyEncrypted: "" },
        });

        expect((await byToken(user.username, "")).body["subsonic-response"].error.code).toBe(40);
    });

    it("locks after 20 wrong tokens, and then answers even the right token with the lock message", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");
        for (let i = 0; i < 20; i++) {
            const res = await ping({ u: user.username, t: md5(`wrong${i}`), s: SALT });
            expect(reply(res).error).toEqual(TOKEN_FAILED);
        }

        const res = await byToken(user.username, key);

        expect(reply(res).error).toEqual({ code: 40, message: expect.stringMatching(/too many wrong sign-in tries/i) });
    });

    it("shares its count with wrong passwords on the same account", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");
        for (let i = 0; i < 20; i++) await ping({ u: user.username, p: "wrong" });

        const res = await byToken(user.username, key);

        expect(reply(res).error.message).toMatch(/too many wrong sign-in tries/i);
    });

    it("answers a password try after 20 wrong tokens with the same sign-in tries message", async () => {
        const user = await mkUser();
        await createApiKey(user.id, "tempo");
        for (let i = 0; i < 20; i++) await ping({ u: user.username, t: md5(`wrong${i}`), s: SALT });

        const res = await ping({ u: user.username, p: PASSWORD });

        expect(reply(res).error).toEqual({
            code: 40,
            message: "Too many wrong sign-in tries. Try again in 15 minutes, or use an app key.",
        });
    });
});

describe("an account with no app key that token login can read", () => {
    const oldKey = async (userId: string) => {
        const key = crypto.randomBytes(32).toString("hex");
        await prisma.apiKey.create({ data: { userId, name: "old", keyHash: hashApiKey(key) } });
        return key;
    };

    it("says so, and spends no try, however often an app polls with an old key", async () => {
        const user = await mkUser();
        const key = await oldKey(user.id);

        for (let i = 0; i < 25; i++) expect(reply(await byToken(user.username, key)).error).toEqual(TOKEN_FAILED);

        expect(triesCounted(user.username, user)).toBe(0);
    });

    it("leaves password login working after an app polled with an old key", async () => {
        const user = await mkUser();
        const key = await oldKey(user.id);
        for (let i = 0; i < 25; i++) await byToken(user.username, key);

        expect(reply(await ping({ u: user.username, p: PASSWORD })).status).toBe("ok");
    });

    it("reads keys once for a try, whether the name is an account or not", async () => {
        const user = await mkUser();
        const key = await oldKey(user.id);
        const reads = jest.spyOn(prisma.apiKey, "findMany");

        await byToken(user.username, key);
        await byToken(`subtoken_nobody_${user.username}`, key);
        const readCount = reads.mock.calls.length;
        reads.mockRestore();

        expect(readCount).toBe(2);
    });

    it("says the same for an account with no keys at all", async () => {
        const user = await mkUser();

        expect(reply(await byToken(user.username, "anything")).error).toEqual(TOKEN_FAILED);
        expect(triesCounted(user.username, user)).toBe(0);
    });

    it("says the same when the only copy is one this server's key cannot read, and keeps the row", async () => {
        const user = await mkUser();
        const foreignKey = crypto.randomBytes(32).toString("hex");
        const unreadable = encrypt(foreignKey).slice(0, -4) + "AAAA";
        const row = await prisma.apiKey.create({
            data: { userId: user.id, name: "foreign", keyHash: hashApiKey(foreignKey), keyEncrypted: unreadable },
        });

        expect(reply(await byToken(user.username, foreignKey)).error).toEqual(TOKEN_FAILED);

        expect(triesCounted(user.username, user)).toBe(0);
        expect((await prisma.apiKey.findUniqueOrThrow({ where: { id: row.id } })).keyEncrypted).toBe(unreadable);
    });

    it("says so even when the count is already spent by wrong passwords", async () => {
        const user = await mkUser();
        const key = await oldKey(user.id);
        for (let i = 0; i < 20; i++) await ping({ u: user.username, p: "wrong" });

        expect(reply(await byToken(user.username, key)).error).toEqual(TOKEN_FAILED);
    });

    it("counts a wrong token once the account has a readable key beside the old one", async () => {
        const user = await mkUser();
        const old = await oldKey(user.id);
        await createApiKey(user.id, "new");

        const res = await byToken(user.username, old);

        expect(reply(res).error).toEqual(TOKEN_FAILED);
        expect(triesCounted(user.username, user)).toBe(1);
    });
});

describe("what a token failure gives away", () => {
    it("answers the same body for an unknown name, a wrong token and an account with no readable key", async () => {
        const keyed = await mkUser();
        await createApiKey(keyed.id, "tempo");
        const bare = await mkUser();
        const token = md5("wrong" + SALT);

        const bodies = [
            await ping({ u: `subtoken_nobody_${keyed.username}`, t: token, s: SALT }),
            await ping({ u: keyed.username, t: token, s: SALT }),
            await ping({ u: bare.username, t: token, s: SALT }),
        ].map((res) => JSON.stringify(res.body));

        expect(new Set(bodies).size).toBe(1);
        expect(JSON.parse(bodies[0])["subsonic-response"].error).toEqual(TOKEN_FAILED);
    });

    it("costs an unknown name and a no-key account no try, however often, and never locks them", async () => {
        const bare = await mkUser();
        seq += 1;
        const nobody = `subtoken_nobody_${seq}`;

        for (let i = 0; i < 25; i++) {
            expect(reply(await byToken(nobody, `k${i}`)).error).toEqual(TOKEN_FAILED);
            expect(reply(await byToken(bare.username, `k${i}`)).error).toEqual(TOKEN_FAILED);
        }

        expect(triesCounted(nobody, null)).toBe(0);
        expect(triesCounted(bare.username, bare)).toBe(0);
    });

    it("keeps the password path answering an unknown name as before, counted by the typed name", async () => {
        seq += 1;
        const nobody = `subtoken_nobody_${seq}`;

        const res = await ping({ u: nobody, p: "wrong" });

        expect(reply(res).error).toEqual({ code: 40, message: "Wrong username or password" });
        expect(triesCounted(nobody, null)).toBe(1);
    });
});

describe("the order when a client sends more than one", () => {
    it("takes apiKey= before t=, and t= before p=", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");

        const keyFirst = await ping({ u: user.username, apiKey: key, t: "00", s: SALT });
        const tokenFirst = await ping({ u: user.username, t: md5(key + SALT), s: SALT, p: "wrong" });
        const noRescue = await ping({ u: user.username, t: "00", s: SALT, p: PASSWORD });

        expect(reply(keyFirst).status).toBe("ok");
        expect(reply(tokenFirst).status).toBe("ok");
        expect(reply(noRescue).error.code).toBe(40);
    });
});

describe("the stored copy", () => {
    it("is in the encrypted format, not the key, and the hash stays the lookup", async () => {
        const user = await mkUser();
        const { key } = await createApiKey(user.id, "tempo");

        const rows = await prisma.$queryRaw<Array<{ keyHash: string; keyEncrypted: string }>>`
            SELECT "keyHash", "keyEncrypted" FROM "ApiKey" WHERE "userId" = ${user.id}
        `;

        expect(isEncryptedFormat(rows[0].keyEncrypted)).toBe(true);
        expect(rows[0].keyEncrypted).not.toContain(key);
        expect(rows[0].keyHash).toBe(hashApiKey(key));
    });

    it("is never in the list of keys", async () => {
        const user = await mkUser();
        await createApiKey(user.id, "tempo");

        const [listed] = await listApiKeys(user.id);

        expect(Object.keys(listed).sort()).toEqual(["createdAt", "id", "lastUsed", "name", "tokenLogin"]);
    });

    it("goes with the key when it is revoked", async () => {
        const user = await mkUser();
        const { id, key } = await createApiKey(user.id, "tempo");

        await prisma.apiKey.delete({ where: { id } });

        expect(reply(await byToken(user.username, key)).error.code).toBe(40);
    });
});
