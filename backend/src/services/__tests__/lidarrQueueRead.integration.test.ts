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
    // What this fake slow Lidarr has taken in and handed out, so the wait below can tell a reply still on the
    // real socket from one Kima has already acted on (ticket 153).
    let queueSeen: number;
    let queueAnswered: number;
    let albumSeen: number;
    let albumAnswered: boolean;

    /** Lidarr answering the album list and each queue ask after `ASK`, or never once the asks reach `silentFrom`. */
    async function slowLidarr(silentFrom = Infinity): Promise<void> {
        queueSeen = 0;
        queueAnswered = 0;
        albumSeen = 0;
        albumAnswered = false;
        let asks = 0;
        slow = http.createServer((req, res) => {
            const [path, query] = req.url!.split("?");
            const pageSize = new URLSearchParams(query).get("pageSize")!;
            const seq = path === "/api/v1/album" ? ONE_PAGE : queueAt[pageSize];
            if (path === "/api/v1/queue") {
                queueSeen++;
                if (++asks >= silentFrom) return;
            } else {
                albumSeen++;
            }
            const exchange = scenario.exchanges.find((e) => e.seq === seq)!;
            const answer = () => {
                if (path === "/api/v1/queue") queueAnswered++;
                else albumAnswered = true;
                res.writeHead(200, { "x-application-version": "3.1.6.5079" }).end(JSON.stringify(exchange.response));
            };
            setTimeout(answer, ASK);
        });
        await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
        await useLidarr(`http://127.0.0.1:${(slow.address() as AddressInfo).port}`);
        jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    }

    /** One real event-loop turn -- `setImmediate` is left unfaked above, so this yields to real sockets. */
    const oneTurn = () => new Promise((resolve) => setImmediate(resolve));

    /**
     * The snapshot once the read ends on its own -- never past `QUEUE_READ_LONGEST_MS` of fake time, since its
     * asks' own timeouts end it there -- or `undefined` if fake time runs out first. A fake second only passes
     * once Kima has acted on every answer Lidarr gave (the next queue ask arriving, or the read ending), never
     * on a counted turn: a loaded host needs more turns than any fixed count gives (ticket 153).
     */
    async function snapshotAfterLongestRead() {
        let read: Awaited<ReturnType<typeof lidarrService.getReconciliationSnapshot>> | undefined;
        let settled = false;
        void lidarrService.getReconciliationSnapshot().then((s) => {
            read = s;
            settled = true;
        });
        // The read's two first asks are dispatched together and land on real sockets a moment later: hold fake
        // time until both have arrived, so no answer is scheduled onto an ask's own timeout the way it was when
        // the first fake second raced ahead of them (ticket 153).
        while (!settled && (queueSeen < 1 || albumSeen < 1)) {
            await oneTurn();
        }
        for (let ms = 0; ms < QUEUE_READ_LONGEST_MS && !settled; ms += 1000) {
            // A few real turns between the fake seconds so sockets keep working while the clock moves. These are
            // hygiene, not the mechanism: nothing below passes a step on a counted turn.
            for (let turn = 0; turn < 5; turn++) await oneTurn();
            await jest.advanceTimersByTimeAsync(1000);
            // A queue answer waits for Kima's next queue ask -- the proof it arrived -- or for the read to end.
            // The album answer has no follow-up ask of its own: its socket rides with the queue's, so it waits
            // for the queue to move at all, or for the read to end.
            while (!settled && ((queueAnswered > 0 && queueAnswered >= queueSeen) || (albumAnswered && queueSeen < 2))) {
                await oneTurn();
            }
        }
        // Fake time reached the limit with the last answer still on the wire: real turns until the read ends,
        // which needs no further fake time. Jest's test budget is the backstop if the read never ends.
        while (!settled) await oneTurn();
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
