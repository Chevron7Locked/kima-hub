/**
 * Every scan, whoever asked for it, waits for the move of the old Soulseek/ folder before it walks the music folder, so
 * it sees the files where they end up. A move that fails is logged and the scan goes ahead.
 */
const order: string[] = [];
const mockScanLibrary = jest.fn(async () => {
    order.push("scan");
    return { tracksAdded: 0, tracksUpdated: 0, tracksMissing: 0, tracksRemoved: 0, tracksCorrupt: 0, libraryChanged: false };
});
jest.mock("../../../services/musicScanner", () => ({
    MusicScannerService: jest.fn().mockImplementation(() => ({ scanLibrary: () => mockScanLibrary() })),
}));
const mockOrganize = jest.fn();
jest.mock("../../organizeSingles", () => ({ organizeSingles: () => mockOrganize() }));
jest.mock("../../../services/playlistImport", () => ({
    playlistImportService: { reconcilePendingTracks: jest.fn().mockResolvedValue({ tracksAdded: 0, playlistsUpdated: 0 }) },
}));
jest.mock("../../../jobs/queueCleaner", () => ({ queueCleaner: { reconcileWithLocalLibrary: jest.fn().mockResolvedValue(undefined) } }));
jest.mock("../../../services/eventBus", () => ({ eventBus: { emit: jest.fn() } }));
jest.mock("../../../services/notificationService", () => ({ notificationService: { create: jest.fn().mockResolvedValue(undefined) } }));
jest.mock("../../../services/libraryChanged", () => ({ markLibraryChanged: jest.fn().mockResolvedValue(new Date()) }));
jest.mock("../../../utils/logger", () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import type { Job } from "bullmq";
import { logger } from "../../../utils/logger";
import { processScan, type ScanJobData } from "../scanProcessor";

const job = (data: ScanJobData) => ({ id: "j1", data, updateProgress: jest.fn().mockResolvedValue(undefined) }) as unknown as Job<ScanJobData>;

beforeEach(() => {
    jest.clearAllMocks();
    order.length = 0;
    mockOrganize.mockImplementation(async () => {
        order.push("move");
    });
});

it.each(["manual-scan", "lidarr-webhook", "subsonic-scan", "auto-sync", undefined])(
    "moves the old Soulseek files before a scan from %s walks the folder",
    async (source) => {
        await processScan(job({ source }));
        expect(order).toEqual(["move", "scan"]);
    },
);

it("holds the scan until a slow move has finished", async () => {
    let finish: () => void = () => {};
    mockOrganize.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const running = processScan(job({ source: "auto-sync" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(mockScanLibrary).not.toHaveBeenCalled();
    finish();
    await running;
    expect(mockScanLibrary).toHaveBeenCalledTimes(1);
});

it("scans anyway, and logs it, when the move fails", async () => {
    mockOrganize.mockRejectedValue(new Error("disk busy"));
    await expect(processScan(job({ source: "manual-scan", userId: "u1" }))).resolves.toBeDefined();
    expect(mockScanLibrary).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("disk busy"));
});

it("scans anyway when the move fails with something that is not an Error", async () => {
    mockOrganize.mockRejectedValue(undefined);
    await expect(processScan(job({ source: "auto-sync" }))).resolves.toBeDefined();
    expect(mockScanLibrary).toHaveBeenCalledTimes(1);
});
