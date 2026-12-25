/**
 * POST /webhooks/lidarr on the real test database, fed the events a real
 * Lidarr sent in recorded runs: an event is stored once and acted on once,
 * Lidarr's secret is checked when one is set, nothing is done while Lidarr is
 * off, and requests without the secret are rate-limited.
 */

import express from "express";
import request from "supertest";
import { prisma } from "../../utils/db";
import { encryptField } from "../../utils/encryption";
import { invalidateSystemSettingsCache } from "../../utils/systemSettings";
import { loadScenario, startLidarrReplay, type Exchange, type LidarrReplay } from "../../__tests__/helpers/lidarrReplay";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { closeQueue } from "../../__tests__/helpers/closeQueue";
import { queues } from "../../workers/queues";
import webhookRoutes from "../webhooks";
import { lidarrEventId } from "../../services/webhookEventStore";
import { whenWebhooksIdle } from "../../services/webhookHandlers";
import * as downloadJobs from "../../services/downloads/jobs";
import { setEnv } from "../../__tests__/helpers/env";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";

// Each test replays real webhook events against the real database and waits for handlers and rate limiters over
// real sockets; that blows Jest's 5-s default on a loaded host while passing alone (ticket 153).
jest.setTimeout(30_000);

const USER = "webhook_route_user";
const complete = loadScenario("complete");
const grab = complete.webhooks.find((w) => w.eventType === "Grab")!.payload;
const download = complete.webhooks.find((w) => w.eventType === "Download")!.payload;
const importFailure = loadScenario("missing-tracks").webhooks.find((w) => w.eventType === "ImportFailure")!.payload;

// Lidarr's history of a download's events of one type, as the route reads it when the webhook arrives: the recorded
// read of another download's grabs, with this one's id, album and the dates given, as one page of `total` records.
const recordedRead = loadScenario("bundle").exchanges.find((e) => e.path.includes("pageSize=100&eventType=1&downloadId="))!;
const historyRead = (historyType: number, downloadId: string, albumId: number, dates: Date[], page = 1, total = dates.length): Exchange => {
    const { records } = recordedRead.response as { records: object[] };
    return {
        ...recordedRead,
        path: recordedRead.path.replace("page=1", `page=${page}`).replace("eventType=1", `eventType=${historyType}`)
            .replace(/downloadId=.*/, `downloadId=${downloadId}`),
        response: {
            ...(recordedRead.response as object),
            page,
            totalRecords: total,
            records: dates.map((date, i) => ({
                ...records[0], id: i + 1, albumId, downloadId, date: date.toISOString().replace(/\.\d+Z$/, "Z"),
            })),
        },
    };
};

function app() {
    const a = express();
    a.use(express.json());
    mountAsServer(a, "/webhooks", webhookRoutes, "/api/webhooks");
    return a;
}

// Lidarr as it stood after the recorded import, so Kima can count the album's tracks.
let lidarr: LidarrReplay;

async function settings(data: Record<string, unknown>) {
    const row = { lidarrEnabled: true, lidarrUrl: lidarr.url, lidarrApiKey: encryptField("key"), lidarrWebhookSecret: null, ...data };
    await prisma.systemSettings.upsert({ where: { id: "default" }, create: { id: "default", ...row }, update: row });
    invalidateSystemSettingsCache();
}

/** The event as it stands once every event the route answered for has been processed and has recorded its outcome. */
async function processed(eventId: string) {
    await whenIdle();
    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: eventId } });
    if (!row.processed && !row.error) throw new Error(`event ${eventId} was never processed`);
    return row;
}

/** Every event the route answered for, and every job move it started, has ended: nothing writes after the case. */
async function whenIdle() {
    await whenWebhooksIdle();
    await downloadJobs.whenIdle();
}

const lidarrEvents = () => prisma.webhookEvent.deleteMany({ where: { source: "lidarr" } });

beforeAll(async () => {
    lidarr = await startLidarrReplay(complete);
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(async () => {
    await lidarrEvents();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await settings({});
});

// The route answers before it has processed the event it stored. A case that sends one waits for it here, so the
// event's write cannot land after the case's cleanup has removed the row.
afterEach(whenIdle);

afterAll(async () => {
    await lidarr.close();
    await useNoLidarr();
    await lidarrEvents();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
    // The webhook handlers load the scan, discover and import queues, which hold Redis sockets open.
    await Promise.all(queues.map(closeQueue));
    await closeEngineConnections();
});

it("answers the verification request with the app version, also when npm did not start the server", async () => {
    // The published image starts with `node dist/index.js`, so npm's own version variable is never set there.
    const restoreEnv = setEnv({ npm_package_version: undefined });
    try {
        const res = await request(app()).get("/webhooks/lidarr/verify");
        expect(res.status).toBe(200);
        expect(res.body.status).toBe("ok");
        expect(res.body.version).toBe(require("../../../package.json").version);
    } finally {
        restoreEnv();
    }
});

it("ignores events while Lidarr is turned off, storing nothing", async () => {
    await settings({ lidarrEnabled: false });
    const res = await request(app()).post("/webhooks/lidarr").send(grab);
    expect(res.status).toBe(202);
    expect(res.body.reason).toBe("lidarr-disabled");
    expect(await prisma.webhookEvent.count({ where: { source: "lidarr" } })).toBe(0);
});

it("refuses a missing or wrong secret once one is set, and takes the right one", async () => {
    await settings({ lidarrWebhookSecret: encryptField("the-secret") });
    expect((await request(app()).post("/webhooks/lidarr").send(grab)).status).toBe(401);
    expect((await request(app()).post("/webhooks/lidarr").set("x-webhook-secret", "wrong").send(grab)).status).toBe(401);
    expect((await request(app()).post("/webhooks/lidarr").set("x-webhook-secret", "the-secret").send(grab)).status).toBe(200);
});

it("refuses an event whose type is not text with a plain 400, storing nothing", async () => {
    expectLog("warn");
    const res = await request(app()).post("/webhooks/lidarr").send({ eventType: 5 });
    expect([res.status, res.body]).toEqual([400, { error: "Invalid request" }]);
    expect(await prisma.webhookEvent.count({ where: { source: "lidarr" } })).toBe(0);
});

it("answers before the event is processed, and the module's idle hook waits until it has recorded its outcome", async () => {
    const res = await request(app()).post("/webhooks/lidarr").send({ eventType: "Test" });
    expect(res.status).toBe(200);

    await whenWebhooksIdle();

    expect(await prisma.webhookEvent.findUniqueOrThrow({ where: { id: res.body.eventId } })).toMatchObject({ processed: true, error: null });
});

it("stores a grab, links the job waiting for its album and acts on a repeat only once", async () => {
    expectLog("warn");
    const lidarrAlbumId = grab.albums[0].id;
    const job = await prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Brad Sucks - Guess Who’s a Mess", type: "album", status: "processing",
            targetMbid: grab.albums[0].mbId, lidarrAlbumId, metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" },
        },
    });

    const first = await request(app()).post("/webhooks/lidarr").send(grab);
    expect(first.status).toBe(200);
    await processed(first.body.eventId);
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } })).lidarrRef).toBe(grab.downloadId);

    const again = await request(app()).post("/webhooks/lidarr").send(grab);
    expect(again.body.eventId).toBe(first.body.eventId);
    expect(await prisma.webhookEvent.count({ where: { source: "lidarr" } })).toBe(1);

    const done = await request(app()).post("/webhooks/lidarr").send(download);
    await processed(done.body.eventId);
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
});

describe("a grab's event id carries the time Lidarr recorded it", () => {
    const waitingJob = () =>
        prisma.downloadJob.create({
            data: {
                userId: USER, subject: "Brad Sucks - Guess Who’s a Mess", type: "album", status: "processing",
                targetMbid: grab.albums[0].mbId, lidarrAlbumId: grab.albums[0].id,
                metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" },
            },
        });
    const historyOf = (...dates: Date[]) => historyRead(1, grab.downloadId, grab.albums[0].id, dates);
    const post = (body: object = grab) => request(app()).post("/webhooks/lidarr").send(body);
    const eventIdOf = async (id: string) => (await prisma.webhookEvent.findUniqueOrThrow({ where: { id } })).eventId;
    const ago = (ms: number) => new Date(Math.floor((Date.now() - ms) / 1000) * 1000);

    it("stores the grab under the time of Lidarr's newest grab of it, and a repeat of it once", async () => {
        const grabbedAt = ago(20_000);
        const restore = lidarr.answerFrom([historyOf(grabbedAt)]);
        try {
            const first = await post();
            const again = await post();
            await processed(first.body.eventId);

            expect(await eventIdOf(first.body.eventId)).toBe(lidarrEventId(grab, grabbedAt));
            expect(again.body.eventId).toBe(first.body.eventId);
            expect(await prisma.webhookEvent.count({ where: { source: "lidarr", eventType: "Grab" } })).toBe(1);
        } finally {
            restore();
        }
    });

    it("takes a grab of the same hash again as a new event and links the job waiting for it", async () => {
        const first = ago(90_000);
        const second = ago(1_000);
        const firstJob = await waitingJob();
        let restore = lidarr.answerFrom([historyOf(first)]);
        try {
            await processed((await post()).body.eventId);
        } finally {
            restore();
        }
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: firstJob.id } })).lidarrRef).toBe(grab.downloadId);
        await prisma.downloadJob.update({ where: { id: firstJob.id }, data: { status: "failed" } });
        const secondJob = await waitingJob();

        restore = lidarr.answerFrom([historyOf(first, second)]);
        try {
            const res = await post();
            await processed(res.body.eventId);
            expect(await eventIdOf(res.body.eventId)).toBe(lidarrEventId(grab, second));
        } finally {
            restore();
        }

        expect(await prisma.webhookEvent.count({ where: { source: "lidarr", eventType: "Grab" } })).toBe(2);
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: secondJob.id } })).lidarrRef).toBe(grab.downloadId);
    });

    it("takes a re-grab for a repeat of the one before it while Lidarr's history lacks its record", async () => {
        const restore = lidarr.answerFrom([historyOf(ago(60_000))]);
        try {
            const first = await post();
            await processed(first.body.eventId);
            const second = await post();

            expect(second.body.eventId).toBe(first.body.eventId);
            expect(await prisma.webhookEvent.count({ where: { source: "lidarr", eventType: "Grab" } })).toBe(1);
        } finally {
            restore();
        }
    });

    it("dates a bundle of more than a page of albums by its first record, which is on the last page", async () => {
        // 250 records over four seconds, newest first as Lidarr lists them: no page but the last holds the first.
        const start = ago(20_000);
        const dates = Array.from({ length: 250 }, (_, i) => new Date(start.getTime() + Math.floor(i / 60) * 1000)).reverse();
        const pages = [0, 1, 2].map((page) => historyRead(1, grab.downloadId, grab.albums[0].id, dates.slice(page * 100, page * 100 + 100), page + 1, 250));
        const restore = lidarr.answerFrom(pages);
        try {
            const res = await post();
            await processed(res.body.eventId);
            expect(await eventIdOf(res.body.eventId)).toBe(lidarrEventId(grab, start));
            expect(lidarr.asked.filter((a) => a.path.includes("/api/v1/history?")).length).toBeGreaterThanOrEqual(3);
        } finally {
            restore();
        }
    });

    it("stores it under the download's id alone when Lidarr's history cannot be read", async () => {
        const res = await post();
        await processed(res.body.eventId);
        expect(await eventIdOf(res.body.eventId)).toBe(`lidarr-Grab-${grab.downloadId}`);
    });

    it("stores it under the download's id alone when history holds only an older grab of it", async () => {
        const restore = lidarr.answerFrom([historyOf(ago(10 * 60_000))]);
        try {
            const res = await post();
            await processed(res.body.eventId);
            expect(await eventIdOf(res.body.eventId)).toBe(`lidarr-Grab-${grab.downloadId}`);
        } finally {
            restore();
        }
    });
});

describe("an import or failure event's id carries the time Lidarr recorded it", () => {
    const junk = loadScenario("junk-at-limit").webhooks.find((w) => w.eventType === "DownloadFailure")!.payload;
    const historyReadOf = (historyType: number, payload: any, ...dates: Date[]) =>
        historyRead(historyType, payload.downloadId, payload.album?.id ?? 0, dates);
    const post = (body: object) => request(app()).post("/webhooks/lidarr").send(body);
    const ago = (ms: number) => new Date(Math.floor((Date.now() - ms) / 1000) * 1000);
    const eventIdOf = async (id: string) => (await prisma.webhookEvent.findUniqueOrThrow({ where: { id } })).eventId;
    const waitingJob = (data: object) =>
        prisma.downloadJob.create({
            data: {
                userId: USER, subject: "Brad Sucks - Guess Who’s a Mess", type: "album", status: "processing",
                metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" }, ...data,
            },
        });
    // The event for a download's first grab, then again for a second grab of the same hash, as Lidarr's history says;
    // each with its own job waiting. Returns the ids the two were stored under and the second job.
    const sendTwice = async (historyType: number, payload: any, job: object) => {
        const first = ago(90_000);
        const second = ago(1_000);
        const ids: string[] = [];
        let secondJob = "";
        for (const history of [[first], [first, second]]) {
            secondJob = (await waitingJob(job)).id;
            const restore = lidarr.answerFrom([historyReadOf(historyType, payload, ...history)]);
            try {
                const res = await post(payload);
                await processed(res.body.eventId);
                ids.push(await eventIdOf(res.body.eventId));
            } finally {
                restore();
            }
            await prisma.downloadJob.updateMany({ where: { id: secondJob, status: "processing" }, data: { status: "failed" } });
        }
        return { ids, first, second, secondJob };
    };
    const jobOf = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });

    it("takes the import of a download grabbed again as a new event and completes the job waiting for it", async () => {
        const { ids, first, second, secondJob } = await sendTwice(8, download, {
            targetMbid: download.album.mbId, lidarrAlbumId: download.album.id, lidarrRef: download.downloadId,
        });

        expect(ids).toEqual([lidarrEventId(download, first), lidarrEventId(download, second)]);
        expect(await prisma.webhookEvent.count({ where: { source: "lidarr", eventType: "Download" } })).toBe(2);
        expect((await jobOf(secondJob)).status).toBe("completed");
    });

    it("takes the import failure of a download grabbed again as a new event", async () => {
        const { ids, first, second } = await sendTwice(7, importFailure, {
            targetMbid: importFailure.album.mbId, lidarrAlbumId: importFailure.album.id, lidarrRef: importFailure.downloadId,
        });

        expect(ids).toEqual([lidarrEventId(importFailure, first), lidarrEventId(importFailure, second)]);
        expect(await prisma.webhookEvent.count({ where: { source: "lidarr", eventType: "ImportFailure" } })).toBe(2);
    });

    it("counts the failure of a download grabbed again against the job waiting for it", async () => {
        const { ids, first, second, secondJob } = await sendTwice(4, junk, { lidarrRef: junk.downloadId });

        expect(ids).toEqual([lidarrEventId(junk, first), lidarrEventId(junk, second)]);
        expect((await jobOf(secondJob)).status).not.toBe("processing");
    });

    it("stores a repeat of an import under the one id, and one history cannot date under the download's id alone", async () => {
        const importedAt = ago(20_000);
        const restore = lidarr.answerFrom([historyReadOf(8, download, importedAt)]);
        try {
            const first = await post(download);
            const again = await post(download);
            expect(again.body.eventId).toBe(first.body.eventId);
            expect(await eventIdOf(first.body.eventId)).toBe(lidarrEventId(download, importedAt));
        } finally {
            restore();
        }
        await whenIdle();
        const undated = await post({ ...download, downloadId: "other-undated-download" });
        expect(await eventIdOf(undated.body.eventId)).toBe(`lidarr-Download-other-undated-download-${download.album.id}`);
    });
});

it("takes Lidarr's import-failure event without counting an attempt; the queue judge decides", async () => {
    const job = await prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Brad Sucks - Guess Who’s a Mess", type: "album", status: "processing", attempts: 1,
            targetMbid: importFailure.album.mbId, lidarrAlbumId: importFailure.album.id, lidarrRef: importFailure.downloadId,
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" },
        },
    });

    const res = await request(app()).post("/webhooks/lidarr").send(importFailure);
    expect(res.status).toBe(200);
    expect((await processed(res.body.eventId)).error).toBeNull();

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row).toMatchObject({ status: "processing", attempts: 1, lidarrRef: importFailure.downloadId });
});

it("never limits requests carrying the secret, and limits the rest", async () => {
    await settings({ lidarrWebhookSecret: encryptField("the-secret") });
    for (let i = 0; i < 130; i++) {
        const res = await request(app()).post("/webhooks/lidarr").set("x-webhook-secret", "the-secret").send({ eventType: "Test" });
        expect(res.status).toBe(200);
    }
    const statuses: number[] = [];
    for (let i = 0; i < 130; i++) {
        statuses.push((await request(app()).post("/webhooks/lidarr").set("x-webhook-secret", "wrong").send({ eventType: "Test" })).status);
    }
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect(statuses.filter((s) => s !== 401 && s !== 429)).toEqual([]);
});
