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

jest.mock("../../organizeSingles", () => ({ organizeSingles: jest.fn().mockResolvedValue(undefined) }));

import { UnrecoverableError, type Job } from "bullmq";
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
    jest.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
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
    const stalled = new UnrecoverableError("job stalled more than allowable limit");
    await reportScanFailure(job(manual, 0, 3), stalled);
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(notificationService.create).toHaveBeenCalledTimes(1);
});

it("reports a job with a single attempt, or none set, on its only try", async () => {
    await reportScanFailure(job(manual, 1, 1), failure());
    await reportScanFailure(job(manual, 1), failure());
    expect(eventBus.emit).toHaveBeenCalledTimes(2);
});

it("files a person's row for any scan they started, whatever started it, under the same key and text", async () => {
    await reportScanFailure(job({ source: "subsonic-scan", userId: "u1" }, 1, 1), failure());
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(notificationService.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "u1", title: "Library scan failed", groupKey: "library-scan", type: "error", message: "disk gone" }),
    );
    await reportScanFailure(job({ userId: "u1" }, 1, 1), failure());
    expect(notificationService.create).toHaveBeenCalledTimes(2);
});

it("also tells the admins, leaving out the person who started it, who has their own row", async () => {
    await reportScanFailure(job({ source: "discover-cleanup", userId: "u1" }, 2, 3), failure());
    expect(notificationService.notifyAdmins).not.toHaveBeenCalled();
    await reportScanFailure(job({ source: "discover-cleanup", userId: "u1" }, 3, 3), failure());
    expect(notificationService.create).toHaveBeenCalledTimes(1);
    expect(notificationService.notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notificationService.notifyAdmins).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Library scan failed", groupKey: "library-scan", message: "disk gone" }),
        { except: "u1" },
    );
});

it("logs an admin notice for a person's scan it could not file, after the person's own row", async () => {
    jest.spyOn(notificationService, "notifyAdmins").mockRejectedValue(new Error("db down"));
    await expect(reportScanFailure(job(manual, 1, 1), failure())).resolves.toBeUndefined();
    expect(notificationService.create).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalled();
});

it("files no person's row, and sends no event, for a scan nobody started", async () => {
    await reportScanFailure(job({ source: "cron" }, 1, 1), failure());
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(notificationService.create).not.toHaveBeenCalled();
});

it("tells every admin when a scan nobody asked for fails for good, and not before its last try", async () => {
    await reportScanFailure(job({ source: "lidarr-webhook" }, 2, 3), failure());
    expect(notificationService.notifyAdmins).not.toHaveBeenCalled();
    await reportScanFailure(job({ source: "lidarr-webhook" }, 3, 3), failure());
    expect(notificationService.notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notificationService.notifyAdmins).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Library scan failed", groupKey: "library-scan", message: "disk gone" }),
        { except: undefined },
    );
    expect(eventBus.emit).not.toHaveBeenCalled();
});

it("tells the admins about an automatic scan with no source too, leaving nobody out", async () => {
    await reportScanFailure(job({}, 1, 1), failure());
    expect(notificationService.notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notificationService.notifyAdmins).toHaveBeenCalledWith(expect.anything(), { except: undefined });
});

it("logs an admin notice it could not file instead of rejecting", async () => {
    jest.spyOn(notificationService, "notifyAdmins").mockRejectedValue(new Error("db down"));
    await expect(reportScanFailure(job({}, 1, 1), failure())).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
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
