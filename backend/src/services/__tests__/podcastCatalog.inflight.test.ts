/**
 * Askers for the same uncached chart share one request to Apple: rows, retries and other users joining a chart
 * already on its way never queue a second request behind Apple's shared limit. Apple's real recorded replies;
 * real Redis. Each step waits for the condition it depends on — the first request reaching Apple, a later asker
 * joining it — rather than guessing from a sleep that the earlier step has happened: under host load a 200 ms
 * sleep ended before the background request had even left, and the joining ask found a finished request and a
 * warm cache instead of one to join (ticket 38).
 */
import { loadRecording, startReplayServer, type ReplayServer } from "../../__tests__/helpers/replayServer";
import { waitForRedisReady } from "../../utils/redis";
import { clearCatalogCache } from "./helpers/catalogCache";
import * as catalog from "../podcastCatalog";
import { INTERACTIVE_PRIORITY, rateLimiter } from "../rateLimiter";
import { setEnv } from "../../__tests__/helpers/env";

const recording = loadRecording("apple", "catalog");
let replay: ReplayServer;

let restoreEnv = () => {};

beforeAll(async () => {
    replay = await startReplayServer(recording);
    restoreEnv = setEnv({ ITUNES_BASE_URL: replay.url });
    await waitForRedisReady();
});

// A test that fails mid-wait must not leave Apple's answer held: the request would still be in flight when the
// replay server closes, and its timeout would sink the worker instead of the test. Every test that holds a reply
// registers its release here, and afterEach lets every held reply go, passed or failed.
let releaseHeld = () => {};
// Every chart a test starts is kept here so afterEach drains it too: askers left unsettled by a failed wait
// would otherwise write their reply to the cache after the next test has already cleared it.
const started: Promise<unknown>[] = [];
const keep = <T>(chart: Promise<T>): Promise<T> => {
    started.push(chart);
    return chart;
};

beforeEach(async () => {
    await clearCatalogCache();
    replay.asked.length = 0;
    replay.onRequest = null;
    releaseHeld = () => {};
    started.length = 0;
});
afterEach(async () => {
    releaseHeld();
    await Promise.allSettled(started);
});

afterAll(async () => {
    restoreEnv();
    await replay.close();
});

// `podcastCatalog.cached` calls `rateLimiter.raise` as the last thing every asker joining a request already in
// flight does, with its own priority whether or not that moves the place (raise only moves it when it is higher),
// and it is `raise`'s only caller outside rateLimiter's tests. A bare spy records the calls and leaves the raise
// itself working, so a test can wait for a join instead of guessing how long it takes.
let raiseSpy: jest.SpyInstance;
beforeEach(() => {
    raiseSpy = jest.spyOn(rateLimiter, "raise");
});
afterEach(() => raiseSpy.mockRestore());

/** Polls `done` until it is true, or fails naming `what`. Everything awaited is the product's own progress. */
async function until(done: () => boolean, what: string): Promise<void> {
    for (const end = Date.now() + 4000; !done(); await new Promise((r) => setTimeout(r, 5))) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    }
}

/** Whether an asker joined the in-flight request asking to be placed at `priority`. */
const joinedAsking = (priority: number) => raiseSpy.mock.calls.some((call) => call[2] === priority);

const chartAsks1507 = () => replay.asked.filter((r) => r.includes("/rss/toppodcasts/") && r.includes("genre=1507"));
const chartAsks = () => replay.asked.filter((r) => r.includes("/rss/toppodcasts/") && r.includes("genre=1495"));

it("asks Apple once when three ask for the same chart while it is on its way", async () => {
    // Hold Apple's answer until all three have asked.
    const held = new Promise<void>((resolve) => (releaseHeld = resolve));
    replay.onRequest = async (request) => {
        if (request.includes("genre=1495")) await held;
    };
    const first = keep(catalog.chart(1495));
    // Only once the first asker reaches Apple is there a request on its way for the others to join.
    await until(() => chartAsks().length > 0, "the first chart request to reach Apple");
    const second = keep(catalog.chart(1495));
    const third = keep(catalog.chart(1495));
    // The two askers that join that request announce themselves by asking `raise` for their own place; once
    // both have, every asker is waiting on the one request and Apple can answer.
    const bothJoined = () => raiseSpy.mock.calls.length >= 2 && joinedAsking(INTERACTIVE_PRIORITY);
    await until(bothJoined, "the second and third asker to join the first request");
    releaseHeld();
    const [a, b, c] = await Promise.all([first, second, third]);
    expect(chartAsks()).toHaveLength(1);
    expect(a).toHaveLength(200);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
});

it("asks again once a request fails, rather than handing that failure to later askers", async () => {
    // nothing listens: the first request fails
    const restoreAppleUrl = setEnv({ ITUNES_BASE_URL: "http://127.0.0.1:9" });
    try {
        await expect(catalog.chart(1495)).rejects.toThrow();
    } finally {
        restoreAppleUrl();
    }
    expect(await catalog.chart(1495)).toHaveLength(200);
    expect(chartAsks()).toHaveLength(1);
});

// Jest runs the queue's tasks at once (src/__mocks__/p-queue.cjs), so these check the place each request holds in
// the queue; that the real queue runs a higher place first, and moves a waiting request when it is raised, is
// p-queue's own behaviour (priority and setPriority).
describe("what a person is waiting on goes to Apple before the category rows", () => {
    const queued: Array<{ request: string; ticket: { priority: number } | undefined }> = [];
    let spy: jest.SpyInstance;
    beforeEach(() => {
        queued.length = 0;
        const real = rateLimiter.execute.bind(rateLimiter);
        spy = jest.spyOn(rateLimiter, "execute").mockImplementation(async (service, fn, options) => {
            const before = replay.asked.length;
            const result = await real(service, fn, options);
            queued.push({ request: replay.asked[before] ?? "?", ticket: options?.ticket ?? { priority: options?.priority ?? 0 } });
            return result;
        });
    });
    afterEach(() => spy.mockRestore());
    const placesOf = (match: string) => queued.filter((q) => q.request.includes(match)).map((q) => q.ticket?.priority);

    it("queues a category row's chart behind a show page's lookup and every other chart", async () => {
        await catalog.chart(1502, "background");
        await catalog.chart(1507);
        await catalog.lookupShows(["1450241676"]);
        expect(placesOf("genre=1502")).toEqual([0]);
        expect(placesOf("genre=1507")).toEqual([INTERACTIVE_PRIORITY]);
        expect(placesOf("/lookup")).toEqual([INTERACTIVE_PRIORITY]);
    });

    it("moves a row's waiting request to the front when a person asks for the same chart, and asks Apple once", async () => {
        const held = new Promise<void>((resolve) => (releaseHeld = resolve));
        replay.onRequest = async () => held;
        const row = keep(catalog.chart(1507, "background"));
        // The person's ask can only share the row's request once it is actually on its way to Apple.
        await until(() => chartAsks1507().length > 0, "the row's request to reach Apple");
        const opened = keep(catalog.chart(1507)); // the person opens that category's page
        const again = keep(catalog.chart(1507, "background")); // another row joins too
        // Apple answers only once the person's ask has joined the row's request asking for the interactive place;
        // the assertion below is that it moved the waiting request to the front. The other row joins at the
        // background place and raises nothing.
        await until(() => joinedAsking(INTERACTIVE_PRIORITY), "the person's ask to join the row's waiting request");
        releaseHeld();
        const [a, b, c] = await Promise.all([row, opened, again]);
        expect(chartAsks1507()).toHaveLength(1);
        expect(placesOf("genre=1507")).toEqual([INTERACTIVE_PRIORITY]);
        expect(b).toEqual(a);
        expect(c).toEqual(a);
    });

    it("lets a category row share a request a person already started, without lowering it", async () => {
        const held = new Promise<void>((resolve) => (releaseHeld = resolve));
        replay.onRequest = async () => held;
        const opened = keep(catalog.chart(1495));
        await until(() => chartAsks().length > 0, "the person's request to reach Apple");
        const row = keep(catalog.chart(1495, "background"));
        // The row joins the person's request asking for the background place: its join is a raise made with 0,
        // and the assertion below is that the request kept its interactive place anyway.
        await until(() => joinedAsking(0), "the row to join the person's request");
        releaseHeld();
        await Promise.all([opened, row]);
        expect(chartAsks()).toHaveLength(1);
        expect(placesOf("genre=1495")).toEqual([INTERACTIVE_PRIORITY]);
    });
});
