/**
 * POST /downloads when Lidarr's settings cannot be read answers 503, so a client tries again, rather than 400 "Lidarr
 * not configured"; with Lidarr cleanly off it still answers 400. Real router, Lidarr settings and database; only auth
 * is stood in.
 */

jest.mock("../../middleware/auth", () => ({
    requireAcquirePermission: require("../../__tests__/helpers/acquireGateOff").acquireGateOff,
    requireAuthOrToken: (req: any, _res: any, next: any) => {
        req.user = { id: "dls_user" };
        next();
    },
    requireAdmin: (_req: any, _res: any, next: any) => next(),
}));

import express from "express";
import request from "supertest";
import downloadsRouter from "../downloads";
import { prisma } from "../../utils/db";
import * as systemSettings from "../../utils/systemSettings";
import { lidarrService } from "../../services/lidarr";
import { logger } from "../../utils/logger";
import { useLidarr, useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { mountAsServer } from "./helpers/serverMount";

const app = express();
app.use(express.json());
mountAsServer(app, "/downloads", downloadsRouter, "/api/downloads");

const USER = "dls_user";
const RG = "d1500000-1111-2222-3333-444455556666";

const post = () =>
    request(app).post("/downloads").send({ type: "album", mbid: RG, subject: "Low - Double Negative", artistName: "Low", albumTitle: "Double Negative" });

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
    await useNoLidarr();
    await closeEngineConnections();
});

it("answers 503 and starts nothing when Lidarr's settings cannot be read", async () => {
    await useLidarr("http://127.0.0.1:1");
    lidarrService.reinitialize();
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    jest.spyOn(systemSettings, "getSystemSettings").mockRejectedValueOnce(new Error("Can't reach database server"));

    const res = await post();

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: expect.stringMatching(/^Lidarr's settings could not be read/) });
    expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(0);
});

it("answers 400 Lidarr not configured with Lidarr cleanly off", async () => {
    await useNoLidarr();

    const res = await post();

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Lidarr not configured. Please add albums manually to your library." });
});
