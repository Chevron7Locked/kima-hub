/**
 * Which Discover week status the page shows when it hears one. A week only moves forward (downloading, scanning,
 * ended); a status for a stage the week has already passed leaves what is shown, whichever way it came (a live event
 * or a fetch that read the server a moment earlier).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

const getDiscoverBatchStatus = vi.fn();
vi.mock("@/lib/api", () => ({ api: { getDiscoverBatchStatus: () => getDiscoverBatchStatus() } }));

import {
    readDiscoverStatus,
    showDiscoverStatus,
    showGenerationUnderWay,
    type DiscoverBatchStatus,
} from "@/lib/discover-status";

let client: QueryClient;

/** Hears a status the way every caller uses the module: what it returns is what the cache holds. */
const hear = (heard: DiscoverBatchStatus) => {
    showDiscoverStatus(client, heard);
    return client.getQueryData<DiscoverBatchStatus>(["discover-batch-status"]);
};

const downloading = (batchId: string, completed = 1): DiscoverBatchStatus => ({
    active: true, status: "downloading", batchId, progress: 25, completed, failed: 0, total: 4,
});
const scanning = (batchId: string): DiscoverBatchStatus => ({
    active: true, status: "scanning", batchId, progress: 100, completed: 4, failed: 0, total: 4,
});
const ended = (batchId: string): DiscoverBatchStatus => ({ active: false, status: null, batchId });

beforeEach(() => {
    client = new QueryClient();
    getDiscoverBatchStatus.mockReset();
});

describe("showDiscoverStatus", () => {
    it("a downloading status heard after the same week's scanning leaves it scanning", () => {
        hear(scanning("week-a"));

        expect(hear(downloading("week-a"))).toEqual(scanning("week-a"));
    });

    it("a running status heard after its week ended leaves it ended", () => {
        hear(downloading("week-a"));
        hear(ended("week-a"));

        expect(hear(scanning("week-a"))).toEqual(ended("week-a"));
    });

    it("a late status for an ended week leaves the next week shown", () => {
        hear(ended("week-a"));
        hear(downloading("week-b"));

        expect(hear(scanning("week-a"))).toEqual(downloading("week-b"));
    });

    it("a week moves forward, and its counts update within a stage", () => {
        expect(hear(downloading("week-a", 1))).toEqual(downloading("week-a", 1));
        expect(hear(downloading("week-a", 3))).toEqual(downloading("week-a", 3));
        expect(hear(scanning("week-a"))).toEqual(scanning("week-a"));
        expect(hear(ended("week-a"))).toEqual(ended("week-a"));
    });

    it("a status naming no week applies over a running week", () => {
        hear(scanning("week-a"));
        const noneRunning: DiscoverBatchStatus = { active: false, status: null };

        expect(hear(noneRunning)).toEqual(noneRunning);
    });

    it("a running status for the week a fetch named as the last ended leaves it ended", () => {
        hear(downloading("week-a"));
        const noneRunning: DiscoverBatchStatus = { active: false, status: null, lastBatchId: "week-a" };
        hear(noneRunning);

        expect(hear(scanning("week-a"))).toEqual(noneRunning);
    });

    it("each cache keeps its own record of the weeks it has heard", () => {
        hear(ended("week-a"));
        client = new QueryClient();

        expect(hear(scanning("week-a"))).toEqual(scanning("week-a"));
    });
});

describe("readDiscoverStatus", () => {
    const nothingRunning = {
        active: false, status: null, progress: null, lastBatchId: "week-a", lastBatchStatus: "completed", generating: false,
    };

    it("a read started before a new week was heard leaves that week shown", async () => {
        let answer!: (status: unknown) => void;
        getDiscoverBatchStatus.mockReturnValue(new Promise((resolve) => { answer = resolve; }));

        const reading = readDiscoverStatus(client);
        hear(downloading("week-b"));
        answer(nothingRunning);

        expect(await reading).toEqual(downloading("week-b"));
    });

    it("a read started after the last status heard is what shows", async () => {
        hear(downloading("week-b"));
        getDiscoverBatchStatus.mockResolvedValue({ ...nothingRunning, lastBatchId: "week-b", lastBatchStatus: "failed" });

        expect(await readDiscoverStatus(client)).toMatchObject({ active: false, lastBatchId: "week-b" });
    });

    it("of two reads, the one answering last but started first leaves the other's answer shown", async () => {
        let answerFirst!: (status: unknown) => void;
        getDiscoverBatchStatus.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }));
        getDiscoverBatchStatus.mockResolvedValueOnce({ ...nothingRunning, generating: true });

        const first = readDiscoverStatus(client);
        client.setQueryData(["discover-batch-status"], await readDiscoverStatus(client));
        answerFirst(nothingRunning);

        expect(await first).toMatchObject({ generating: true });
    });

    it("a read dropped for a newer one does not stop the newer one's answer showing", async () => {
        client.setQueryData(["discover-batch-status"], nothingRunning);
        let answerFirst!: (status: unknown) => void;
        let answerSecond!: (status: unknown) => void;
        getDiscoverBatchStatus.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }));
        getDiscoverBatchStatus.mockReturnValueOnce(new Promise((resolve) => { answerSecond = resolve; }));

        const dropped = readDiscoverStatus(client);
        const second = readDiscoverStatus(client);
        answerFirst(nothingRunning);
        await dropped;
        answerSecond({ ...nothingRunning, generating: true });

        expect(await second).toMatchObject({ generating: true });
    });

    it("a late status left unshown does not stop a read started before it", async () => {
        hear(scanning("week-a"));
        let answer!: (status: unknown) => void;
        getDiscoverBatchStatus.mockReturnValue(new Promise((resolve) => { answer = resolve; }));

        const reading = readDiscoverStatus(client);
        hear(downloading("week-a"));
        answer({ ...nothingRunning, lastBatchId: "week-a", lastBatchStatus: "completed" });

        expect(await reading).toMatchObject({ active: false, lastBatchId: "week-a" });
    });
});

describe("showGenerationUnderWay", () => {
    it("keeps the week a live event just ended as the last week", () => {
        hear(ended("week-a"));

        showGenerationUnderWay(client);

        expect(client.getQueryData(["discover-batch-status"])).toMatchObject({
            active: false, generating: true, lastBatchId: "week-a",
        });
    });
});
