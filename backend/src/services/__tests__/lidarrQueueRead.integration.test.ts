/**
 * Kima reads Lidarr's whole download queue, however long (ticket 125): Lidarr pages it, so a page 1 holding fewer
 * than `totalRecords` is asked again at that size, while the queue grows, up to a bound. Real database; Lidarr
 * 3.1.6.5079 answers as recorded in `queue-paged` (2026-12-05), its queue grown from two items to four. Filling a real
 * queue past 1000 was impractical, so page 1 is Lidarr's reply at `pageSize=1`, served for Kima's `pageSize=1000` ask:
 * it stands for a queue over 1000, and the rule under test is the same.
 */
import http from "http";
import type { AddressInfo } from "net";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { lidarrService, QUEUE_READ_LONGEST_MS } from "../lidarr";
import { letGoOfDownload } from "../lidarrRemovals";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { useLidarr, useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { loadScenario, startLidarrReplay, type LidarrReplay } from "../../__tests__/helpers/lidarrReplay";
import * as downloadJobs from "../downloads/jobs";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const USER = "zz-queue-read-user";
const scenario = loadScenario("queue-paged");
// Seqs in `queue-paged`: page 1 at full size with two queued, then the album list; page 1 at size 1 with two; the
// queue at two; three queued, asked at size two; the queue at three, four.
const ONE_PAGE = 2;
const PAGE_OF_ONE = 3;
const AT_TWO = 4;
const THREE_AT_TWO = 5;
const AT_THREE = 6;
const AT_FOUR = 8;
// Lidarr sorts by time left, so the first item added is listed only once the page holds every item.
const ITEM_1 = "blackhole_Queue Test - Item 1_639321207570015430";
const ITEM_1_QUEUE_ID = 871871700;
const ITEM_2 = "blackhole_Queue Test - Item 2_639321207570055433";
const ITEM_3 = "blackhole_Queue Test - Item 3_639321207819667546";
const ITEM_4 = "blackhole_Queue Test - Item 4_639321207851861293";

let lidarr: LidarrReplay;
let warn: jest.SpyInstance;

/** Lidarr's queue at `seq`, with page 1 holding only the first item of a longer queue. */
function queueLongerThanAPage(seq: number): void {
    lidarr.at(seq);
    const pageOfOne = scenario.exchanges.find((e) => e.seq === PAGE_OF_ONE)!;
    lidarr.answerFrom([{ ...pageOfOne, path: pageOfOne.path.replace("pageSize=1&", "pageSize=1000&") }]);
}

const queueAsks = () =>
    lidarr.asked.filter((a) => a.path.startsWith("/api/v1/queue?")).map((a) => new URLSearchParams(a.path.split("?")[1]).get("pageSize"));

const readers: [string, () => Promise<string[]>][] = [
    ["getQueueItems", async () => (await lidarrService.getQueueItems()).map((q) => q.downloadId)],
    ["the reconcile snapshot", async () => [...(await lidarrService.getReconciliationSnapshot())!.queue.keys()]],
];

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(async () => {
    warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    lidarr = await startLidarrReplay(scenario);
    await useLidarr(lidarr.url);
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await lidarr.close();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: { startsWith: "blackhole_Queue Test" } } });
});

afterAll(async () => {
    await useNoLidarr();
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe.each(readers)("%s", (_label, read) => {
    it("asks once for a queue that fits on one page", async () => {
        lidarr.at(ONE_PAGE);

        expect((await read()).sort()).toEqual([ITEM_1, ITEM_2]);
        expect(queueAsks()).toEqual(["1000"]);
    });

    it("asks again at Lidarr's total for a queue longer than one page", async () => {
        queueLongerThanAPage(AT_TWO);

        expect((await read()).sort()).toEqual([ITEM_1, ITEM_2]);
        expect(queueAsks()).toEqual(["1000", "2"]);
    });

    it("asks again while the queue grows between asks", async () => {
        queueLongerThanAPage(AT_THREE);

        expect((await read()).sort()).toEqual([ITEM_1, ITEM_2, ITEM_3]);
        expect(queueAsks()).toEqual(["1000", "2", "3"]);
        expect(warn).not.toHaveBeenCalled();
    });

    it("stops after three asks, keeping the fullest reply and logging what it is short", async () => {
        queueLongerThanAPage(AT_FOUR);

        expect((await read()).sort()).toEqual([ITEM_2, ITEM_3, ITEM_4]);
        expect(queueAsks()).toEqual(["1000", "2", "3"]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("3 of 4"));
    });
});

it("holds a download listed past the first page when Lidarr refuses to let go of it", async () => {
    queueLongerThanAPage(AT_TWO);
    lidarr.refuse("DELETE", "/api/v1/queue/");

    expect(await letGoOfDownload(ITEM_1, "Cancelled by user")).toBe(false);
    expect(lidarr.asked.some((a) => a.method === "DELETE" && a.path.startsWith(`/api/v1/queue/${ITEM_1_QUEUE_ID}?`))).toBe(true);
});

it("keeps a running job whose download is listed past the first page", async () => {
    queueLongerThanAPage(AT_TWO);
    const job = await prisma.downloadJob.create({
        data: { userId: USER, subject: "Album", type: "album", status: "processing", lidarrRef: ITEM_1, metadata: {} },
    });

    await simpleDownloadManager.syncWithLidarrQueue(await lidarrService.getReconciliationSnapshot());

    const after = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(after.status).toBe("processing");
    expect((after.metadata as any).queueSyncMissingCount).toBeUndefined();
});

describe("a Lidarr slow to answer", () => {
    const ASK = 29_000;
    // The queue growing through three asks: page 1 lists one of two, then two of three, then all three.
    const queueAt: Record<string, number> = { "1000": PAGE_OF_ONE, "2": THREE_AT_TWO, "3": AT_THREE };
    let slow: http.Server;
    let firstAsk: Promise<void>;

    /** Lidarr answering the album list and each queue ask after `ASK`, or never once the asks reach `silentFrom`. */
    async function slowLidarr(silentFrom = Infinity): Promise<void> {
        let asks = 0;
        let asked!: () => void;
        firstAsk = new Promise((resolve) => (asked = resolve));
        slow = http.createServer((req, res) => {
            asked();
            const [path, query] = req.url!.split("?");
            const pageSize = new URLSearchParams(query).get("pageSize")!;
            const seq = path === "/api/v1/album" ? ONE_PAGE : queueAt[pageSize];
            if (path === "/api/v1/queue" && ++asks >= silentFrom) return;
            const exchange = scenario.exchanges.find((e) => e.seq === seq)!;
            const answer = () => res.writeHead(200, { "x-application-version": "3.1.6.5079" }).end(JSON.stringify(exchange.response));
            setTimeout(answer, ASK);
        });
        await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
        await useLidarr(`http://127.0.0.1:${(slow.address() as AddressInfo).port}`);
        jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    }

    /** The snapshot as it stands `QUEUE_READ_LONGEST_MS` after Lidarr's first ask, or `undefined`. */
    async function snapshotAfterLongestRead() {
        let read: Awaited<ReturnType<typeof lidarrService.getReconciliationSnapshot>> | undefined;
        void lidarrService.getReconciliationSnapshot().then((s) => (read = s));
        await firstAsk;
        // Fake time steps a second at a time, with real event-loop turns between, so Lidarr's sockets keep up.
        for (let ms = 0; ms < QUEUE_READ_LONGEST_MS; ms += 1000) {
            for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
            await jest.advanceTimersByTimeAsync(1000);
        }
        return read;
    }

    afterEach(async () => {
        jest.useRealTimers();
        slow.closeAllConnections();
        await new Promise((resolve) => slow.close(resolve));
    });

    it("reads the whole queue within the longest queue read when every ask answers just inside its timeout", async () => {
        await slowLidarr();

        expect([...(await snapshotAfterLongestRead())!.queue.keys()].sort()).toEqual([ITEM_1, ITEM_2, ITEM_3].sort());
    });

    it("counts the snapshot as none within the longest queue read when the last ask is never answered", async () => {
        await slowLidarr(3);

        expect(await snapshotAfterLongestRead()).toBeNull();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Snapshot skipped this cycle"));
    });
});
