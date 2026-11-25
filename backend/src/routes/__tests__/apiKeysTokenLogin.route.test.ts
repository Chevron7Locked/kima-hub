/**
 * GET /api/api-keys says whether each key works for Subsonic token login: it has an encrypted copy this server's
 * encryption key can read. The list never carries the key or its copy.
 */
import express from "express";
import request from "supertest";
import { prisma } from "../../utils/db";
import { generateToken } from "../../middleware/auth";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { createApiKey, hashApiKey } from "../../services/users/apiKeyStore";
import { mountApi } from "../mounts";
import { encrypt } from "../../utils/encryption";

const USER = "zz-apikey-tokenlogin-user";
const bearer = `Bearer ${generateToken({ id: USER, username: USER, role: "admin", tokenVersion: 0 })}`;
const health = (_req: express.Request, res: express.Response) => {
    res.json({ status: "ok" });
};

const app = express();
app.use(express.json());
mountApi(app, { health, publicVibe: false });

const listed = async () => {
    const res = await request(app).get("/api/api-keys").set("Authorization", bearer);
    expect(res.status).toBe(200);
    return res.body.apiKeys as Array<Record<string, unknown>>;
};

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "admin", tokenVersion: 0 } });
});
beforeEach(async () => {
    await prisma.apiKey.deleteMany({ where: { userId: USER } });
});
afterAll(async () => {
    await prisma.apiKey.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe("GET /api/api-keys tokenLogin", () => {
    it("is true for a key whose copy this server can read", async () => {
        const made = await createApiKey(USER, "readable");

        const [row] = await listed();

        expect(row).toMatchObject({ id: made.id, name: "readable", tokenLogin: true });
    });

    it("is false for a key made before the copy existed", async () => {
        await prisma.apiKey.create({ data: { userId: USER, name: "old", keyHash: hashApiKey("old-key"), keyEncrypted: null } });

        const [row] = await listed();

        expect(row).toMatchObject({ name: "old", tokenLogin: false });
    });

    it("is false for a copy the current encryption key cannot read, and the copy is left as it was", async () => {
        const unreadable = "xc1.bm90LXJlYWRhYmxlLW5vdC1yZWFkYWJsZS1ub3QtcmVhZGFibGUtbm90LXJlYWRhYmxl";
        const made = await prisma.apiKey.create({
            data: { userId: USER, name: "locked", keyHash: hashApiKey("locked-key"), keyEncrypted: unreadable },
        });

        const [row] = await listed();

        expect(row).toMatchObject({ name: "locked", tokenLogin: false });
        expect((await prisma.apiKey.findUniqueOrThrow({ where: { id: made.id } })).keyEncrypted).toBe(unreadable);
    });

    it("is false for an empty copy", async () => {
        await prisma.apiKey.create({ data: { userId: USER, name: "empty", keyHash: hashApiKey("empty-key"), keyEncrypted: "" } });

        const [row] = await listed();

        expect(row.tokenLogin).toBe(false);
    });

    it("is false for a copy that reads as some other key (decrypted with the wrong encryption key)", async () => {
        await prisma.apiKey.create({
            data: { userId: USER, name: "stray", keyHash: hashApiKey("real-key"), keyEncrypted: encrypt("not-the-key") },
        });

        const [row] = await listed();

        expect(row.tokenLogin).toBe(false);
    });

    it("keeps the existing fields and never returns the key or its copy", async () => {
        const made = await createApiKey(USER, "shape");

        const [row] = await listed();

        expect(Object.keys(row).sort()).toEqual(["createdAt", "id", "lastUsed", "name", "tokenLogin"]);
        expect(JSON.stringify(row)).not.toContain(made.key);
    });
});
