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
import { lidarrGrabEventId } from "../../services/webhookEventStore";
import { whenWebhooksIdle } from "../../services/webhookHandlers";
import * as downloadJobs from "../../services/downloads/jobs";
import { setEnv } from "../../__tests__/helpers/env";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { mountAsServer } from "./helpers/serverMount";

const USER = "webhook_route_user";
const complete = loadScenario("complete");
const grab = complete.webhooks.find((w) => w.eventType === "Grab")!.payload;
const download = complete.webhooks.find((w) => w.eventType === "Download")!.payload;
const importFailure = loadScenario("missing-tracks").webhooks.find((w) => w.eventType === "ImportFailure")!.payload;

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
    // Lidarr's history of this download's grabs, as the route reads it when the webhook arrives: the recorded read of
    // another download's, with this one's id and the dates given.
    const recordedRead = loadScenario("bundle").exchanges.find((e) => e.path.includes("pageSize=100&eventType=1&downloadId="))!;
    const historyOf = (...dates: Date[]): Exchange => {
        const { records } = recordedRead.response as { records: object[] };
        return {
            ...recordedRead,
            path: recordedRead.path.replace(/downloadId=.*/, `downloadId=${grab.downloadId}`),
            response: {
                ...(recordedRead.response as object),
                records: dates.map((date, i) => ({
                    ...records[0], id: i + 1, albumId: grab.albums[0].id, downloadId: grab.downloadId,
                    date: date.toISOString().replace(/\.\d+Z$/, "Z"),
                })),
            },
        };
    };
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

            expect(await eventIdOf(first.body.eventId)).toBe(lidarrGrabEventId(grab.downloadId, grabbedAt));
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
            expect(await eventIdOf(res.body.eventId)).toBe(lidarrGrabEventId(grab.downloadId, second));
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
