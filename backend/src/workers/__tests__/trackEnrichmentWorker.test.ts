/**
 * The recording worker's turn for one job: it skips a job whose claim was re-issued before it starts, and says what
 * `identifyTrack` returned, so a refused report (a claim re-issued while it worked) is logged as refused and not as
 * a settled question. Redis, BullMQ and the identification job are mocked.
 */

type Processor = (job: { id: string; data: { trackId: string; trackTitle: string } }) => Promise<void>;
let processor: Processor | undefined;

jest.mock("bullmq", () => ({
    Worker: jest.fn().mockImplementation((_queue: string, run: Processor) => {
        processor = run;
        return { on: jest.fn() };
    }),
}));

jest.mock("../enrichmentQueues", () => ({
    createWorkerConnection: jest.fn(),
    QUEUE_NAMES: { TRACKS: "tracks" },
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn().mockResolvedValue({ enrichmentConcurrency: 1 }),
}));

const mockIdentifyTrack = jest.fn();
jest.mock("../enrichment/identification", () => ({
    identifyTrack: (...args: unknown[]) => mockIdentifyTrack(...args),
}));

const mockClaimIsCurrent = jest.fn();
jest.mock("../../services/stages/stageRecords", () => ({
    claimIsCurrent: (...args: unknown[]) => mockClaimIsCurrent(...args),
    fail: jest.fn(),
}));

const mockDebug = jest.fn();
jest.mock("../../utils/logger", () => ({
    logger: { debug: (...args: unknown[]) => mockDebug(...args), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { startTrackEnrichmentWorker } from "../trackEnrichmentWorker";

const job = { id: "t1-2-r0", data: { trackId: "t1", trackTitle: "Song" } };
const logged = () => mockDebug.mock.calls.map((call) => String(call[0]));

beforeEach(async () => {
    jest.clearAllMocks();
    mockClaimIsCurrent.mockResolvedValue(true);
    await startTrackEnrichmentWorker();
});

describe("the recording worker's turn", () => {
    it("logs a refused job as refused, with nothing recorded, not as a settled question", async () => {
        mockIdentifyTrack.mockResolvedValue("refused");

        await processor!(job);

        expect(mockIdentifyTrack).toHaveBeenCalledWith("t1", "t1-2-r0");
        expect(logged().some((line) => line.includes("refused") && line.includes("no answer recorded"))).toBe(true);
        expect(logged().some((line) => line.includes("settled"))).toBe(false);
    });

    it("logs every other outcome as the question settled with that outcome", async () => {
        for (const outcome of ["identified", "no_match", "deferred"]) {
            mockDebug.mockClear();
            mockIdentifyTrack.mockResolvedValue(outcome);

            await processor!(job);

            expect(logged().some((line) => line.includes(`settled (${outcome})`))).toBe(true);
            expect(logged().some((line) => line.includes("refused"))).toBe(false);
        }
    });

    it("does not start a job whose claim was re-issued before it began", async () => {
        mockClaimIsCurrent.mockResolvedValue(false);

        await processor!(job);

        expect(mockIdentifyTrack).not.toHaveBeenCalled();
    });
});
