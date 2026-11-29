/**
 * POST /system-settings/test-lidarr logs the address it tests as its host and port at most: a typed `user:pass@` or
 * query string never reaches the log. Real router; the Lidarr client is stubbed.
 */

jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: any, _res: any, next: any) => {
        req.user = { id: "user-1", username: "tester", role: "admin" };
        next();
    },
    requireAdmin: (req: any, _res: any, next: any) => {
        req.user = { id: "user-1", username: "tester", role: "admin" };
        next();
    },
}));

jest.mock("../../services/lidarrClient", () => ({
    ...jest.requireActual("../../services/lidarrClient"),
    createLidarrClient: jest.fn(() => ({ get: jest.fn(async () => ({ data: { version: "2.9.6" } })) })),
}));

import request from "supertest";
import express from "express";
import systemSettingsRouter from "../systemSettings";
import { logger } from "../../utils/logger";
import { queues } from "../../workers/queues";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { closeQueue } from "../../__tests__/helpers/closeQueue";
import { mountAsServer } from "./helpers/serverMount";

afterAll(async () => {
    await Promise.all(queues.map((q) => closeQueue(q)));
    await closeClient(redisClient);
});

const app = express();
app.use(express.json());
mountAsServer(app, "/system-settings", systemSettingsRouter, "/api/system-settings");

const captureLogs = () => {
    const spies = (["debug", "info", "warn", "error"] as const).map((level) => jest.spyOn(logger, level));
    return () => spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" ")));
};

afterEach(() => jest.restoreAllMocks());

describe("POST /system-settings/test-lidarr", () => {
    it("logs the host and port, never the credentials or query typed into the address", async () => {
        const lines = captureLogs();
        const res = await request(app)
            .post("/system-settings/test-lidarr")
            .send({ url: "http://user:secret@lidarr:8686/?apikey=x", apiKey: "key-1" });

        expect(res.status).toBe(200);
        expect(res.body.version).toBe("2.9.6");
        const text = lines().join("\n");
        expect(text).toContain("lidarr:8686");
        expect(text).not.toContain("secret");
        expect(text).not.toContain("apikey");
        expect(text).not.toContain("user:");
    });

    it("logs nothing of an address that does not parse", async () => {
        const lines = captureLogs();
        const res = await request(app)
            .post("/system-settings/test-lidarr")
            .send({ url: "not an address secret", apiKey: "key-1" });

        expect(res.status).toBe(200);
        expect(lines().join("\n")).not.toContain("secret");
    });
});
