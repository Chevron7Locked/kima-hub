/**
 * A scan queue job gets several attempts. The worker's `failed` event reports the failure (`reportScanFailure`:
 * the `scan:complete` event with an error and the "Library scan failed" row) only when BullMQ will not retry it,
 * including a job it fails without running; `processScan` itself reports nothing. The scanner is faked.
 */
const mockScanLibrary = jest.fn();
let mockScannerChangedLibrary = false;
jest.mock("../../../services/musicScanner", () => ({
    MusicScannerService: jest.fn().mockImplementation(() => ({
        scanLibrary: (...a: unknown[]) => mockScanLibrary(...a),
        get libraryChanged() {
            return mockScannerChangedLibrary;
        },
    })),
}));

import type { Job } from "bullmq";
import { prisma } from "../../../utils/db";
import { eventBus } from "../../../services/eventBus";
import { notificationService } from "../../../services/notificationService";
import { logger } from "../../../utils/logger";
import { libraryChangedAt } from "../../../services/libraryChanged";
import { markedTime } from "../../../__tests__/helpers/libraryMarker";
import { processScan, reportScanFailure, type ScanJobData } from "../scanProcessor";

const job = (data: ScanJobData, attemptsMade: number, attempts?: number) =>
    ({ id: "scan-full", data, attemptsMade, opts: { attempts }, updateProgress: jest.fn().mockResolvedValue(undefined) }) as unknown as Job<ScanJobData>;
const manual: ScanJobData = { source: "manual-scan", userId: "u1" };

beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(eventBus, "emit").mockReturnValue(undefined as never);
    jest.spyOn(notificationService, "create").mockResolvedValue(undefined as never);
    jest.spyOn(logger, "error").mockImplementation(() => {});
    mockScannerChangedLibrary = false;
    mockScanLibrary.mockRejectedValue(new Error("disk gone"));
});

afterAll(async () => {
    await prisma.$disconnect();
});

const failure = (message = "disk gone") => new Error(message);

it("says nothing about a failed attempt that BullMQ will retry", async () => {
    await reportScanFailure(job(manual, 1, 3), failure());
    await reportScanFailure(job(manual, 2, 3), failure());
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(notificationService.create).not.toHaveBeenCalled();
});

it("reports the failure once, when the attempt BullMQ will not retry has failed", async () => {
    await reportScanFailure(job(manual, 3, 3), failure());
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(eventBus.emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: "scan:complete", userId: "u1", payload: { jobId: "scan-full", error: "disk gone" } }),
    );
    expect(notificationService.create).toHaveBeenCalledTimes(1);
    expect(notificationService.create).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Library scan failed", groupKey: "library-scan", type: "error", message: "disk gone" }),
    );
});

it("reports a job BullMQ failed as stalled, which never ran, even with attempts left", async () => {
    const stalled = Object.assign(new Error("job stalled more than allowable limit"), { name: "UnrecoverableError" });
    await reportScanFailure(job(manual, 0, 3), stalled);
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(notificationService.create).toHaveBeenCalledTimes(1);
});

it("reports a job with a single attempt, or none set, on its only try", async () => {
    await reportScanFailure(job(manual, 1, 1), failure());
    await reportScanFailure(job(manual, 1), failure());
    expect(eventBus.emit).toHaveBeenCalledTimes(2);
});

it("files a row only for a scan a person started, and an event only when there is a person", async () => {
    await reportScanFailure(job({ source: "cron", userId: "u1" }, 1, 1), failure());
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(notificationService.create).not.toHaveBeenCalled();
    await reportScanFailure(job({ source: "cron" }, 1, 1), failure());
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
});

it("fails a scan without reporting it: the worker does that once, after the last try", async () => {
    await expect(processScan(job(manual, 2, 3))).rejects.toThrow("disk gone");
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(notificationService.create).not.toHaveBeenCalled();
});

it("still moves the library marker on an attempt that will be retried", async () => {
    const before = (await markedTime()).getTime();
    await new Promise((r) => setTimeout(r, 15));
    mockScannerChangedLibrary = true;
    await expect(processScan(job(manual, 0, 3))).rejects.toThrow("disk gone");
    expect(await libraryChangedAt()).toBeGreaterThan(before);
});
