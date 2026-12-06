/**
 * POST /system-settings/test-lidarr logs the address it tests as its host and port at most: a typed `user:pass@` or
 * query string never reaches the log. Real router; the Lidarr client is stubbed, except where an address answers as
 * recorded (a Lidarr 3.1.6.5079, and Traefik, nginx and Caddy with no route to Lidarr): then /test-lidarr and
 * /lidarr-profiles tell an admin the address is not Lidarr, or refused the API key, as a 502 naming the status.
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
import { createLidarrClient } from "../../services/lidarrClient";
import { LIDARR_3, PROXIES, recordedReply, startRecordedAddress } from "../../__tests__/helpers/lidarrAddresses";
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

describe("an address that answers as recorded", () => {
    const realClient = jest.requireActual("../../services/lidarrClient").createLidarrClient;
    const asRecorded = () => (createLidarrClient as jest.Mock).mockImplementation(realClient);
    const profiles = (url: string, apiKey = "key") =>
        request(app).post("/system-settings/lidarr-profiles").send({ url, apiKey });
    const testLidarr = (url: string, apiKey = "key") =>
        request(app).post("/system-settings/test-lidarr").send({ url, apiKey });

    describe(LIDARR_3, () => {
        const who = LIDARR_3;

        it("passes the connection test and reports its version", async () => {
            asRecorded();
            const lidarr = await startRecordedAddress(who);
            try {
                const res = await testLidarr(lidarr.url).expect(200);

                expect(res.body).toMatchObject({ success: true, version: "3.1.6.5079" });
            } finally {
                await lidarr.close();
            }
        });

        it("lists its quality and metadata profiles", async () => {
            asRecorded();
            const lidarr = await startRecordedAddress(who);
            try {
                const res = await profiles(lidarr.url).expect(200);

                expect(res.body.qualityProfiles.length).toBeGreaterThan(0);
                expect(res.body.metadataProfiles.length).toBeGreaterThan(0);
            } finally {
                await lidarr.close();
            }
        });

        it.each([
            ["test-lidarr", testLidarr],
            ["lidarr-profiles", profiles],
        ])("%s tells a wrong API key apart from a missing Lidarr", async (_route, call) => {
            asRecorded();
            const lidarr = await startRecordedAddress(who);
            try {
                const res = await call(lidarr.url, "wrong").expect(502);

                expect(res.body).toEqual({ error: "The address answered 401: check the Lidarr API key" });
            } finally {
                await lidarr.close();
            }
        });
    });

    describe.each(PROXIES)("%s", (who) => {
        it("fails the connection test as an address that is not Lidarr", async () => {
            asRecorded();
            const proxy = await startRecordedAddress(who);
            try {
                const status = recordedReply(who, "GET", "/api/v1/system/status")!.status;
                const res = await testLidarr(proxy.url).expect(502);

                expect(res.body).toEqual({ error: `The address answered ${status}, but not as Lidarr` });
            } finally {
                await proxy.close();
            }
        });

        it("fails the profile fetch the same way", async () => {
            asRecorded();
            const proxy = await startRecordedAddress(who);
            try {
                const status = recordedReply(who, "GET", "/api/v1/qualityprofile")!.status;
                const res = await profiles(proxy.url).expect(502);

                expect(res.body).toEqual({ error: `The address answered ${status}, but not as Lidarr` });
            } finally {
                await proxy.close();
            }
        });
    });
});
