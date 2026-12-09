/**
 * GET /library/scan/status/:jobId answers a scan job's state while it waits, runs, completes or fails, and 404 when the
 * queue holds no such job or the job is in no state any more (removed as it was read). POST /library/scan says whether
 * its request queued a scan or joined one already live. The queue is stood in for.
 */
jest.mock("../../../middleware/auth", () => ({
    requireAdmin: jest.fn((req: any, _res: any, next: any) => {
        req.user = { id: "scan-admin", username: "admin", role: "admin" };
        next();
    }),
}));
const mockGetJob = jest.fn();
jest.mock("../../../workers/queues", () => ({ scanQueue: { getJob: (...a: unknown[]) => mockGetJob(...a) } }));

import express from "express";
import request from "supertest";
import router from "../scan";
import * as scanRequest from "../../../workers/scanRequest";
import * as organize from "../../../workers/organizeSingles";
import { mountAsServer } from "../../__tests__/helpers/serverMount";

const app = mountAsServer(express(), "/library", router, "/api/library", { standIn: true });
const jobIn = (state: string, extra: object = {}) => ({ getState: async () => state, progress: 40, returnvalue: undefined, ...extra });

const mockRequestScan = jest.spyOn(scanRequest, "requestScan");

beforeEach(() => {
    mockGetJob.mockReset();
    mockRequestScan.mockReset();
    jest.spyOn(organize, "organizeSingles").mockReturnValue(new Promise<void>(() => {}));
});

describe.each(["waiting", "prioritized", "delayed", "active", "completed", "failed"])("a scan job that is %s", (state) => {
    it("is answered with that state", async () => {
        mockGetJob.mockResolvedValue(jobIn(state));
        const res = await request(app).get("/library/scan/status/scan-full");
        expect(res.status).toBe(200);
        expect(res.body.status).toBe(state);
    });
});

it("answers 404 for a job the queue does not hold", async () => {
    mockGetJob.mockResolvedValue(undefined);
    expect((await request(app).get("/library/scan/status/scan-full")).status).toBe(404);
});

it("answers 404, not a state, for a job that is in no state any more", async () => {
    mockGetJob.mockResolvedValue(jobIn("unknown"));
    const res = await request(app).get("/library/scan/status/scan-full");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Job not found");
});

it("says a requested scan was queued", async () => {
    mockRequestScan.mockResolvedValue({ queued: true, jobId: "scan-full" });
    const res = await request(app).post("/library/scan");
    expect(res.body).toEqual(expect.objectContaining({ jobId: "scan-full", queued: true }));
    expect(mockRequestScan).toHaveBeenCalledWith({ userId: "scan-admin", source: "manual-scan" });
});

it("says a request that joined a scan already live did not queue one", async () => {
    mockRequestScan.mockResolvedValue({ queued: false, jobId: "scan-full", reason: "identical scan already active" });
    const res = await request(app).post("/library/scan");
    expect(res.body).toEqual(expect.objectContaining({ jobId: "scan-full", queued: false }));
});

it("queues the scan without waiting for the move of the old Soulseek folder, which the scan job waits for", async () => {
    mockRequestScan.mockResolvedValue({ queued: true, jobId: "scan-full" });
    const res = await request(app).post("/library/scan");
    expect(res.status).toBe(200);
    expect(organize.organizeSingles).not.toHaveBeenCalled();
});
