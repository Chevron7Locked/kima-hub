/**
 * Missed webhooks recovered from the history a real Lidarr returned (recorded missing-tracks and
 * bundle runs), on the real test database: a missed grab links its job once under the webhook's own
 * event id; a delivered event is left alone; an import-incomplete record counts no attempt; the read
 * reaches back to the oldest active download; a two-album grab is recovered as one grab listing both;
 * each import carries the files history shows for its album; file history is read only for new imports;
 * a recovered grab is judged against removals as of the history record's date, also when replayed;
 * a grab of a hash seen before, and its import or failure, is a new event, and one heard live and read from history
 * is handled once; a download's grab history is read over every page.
 */

import http from "http";
import type { AddressInfo } from "net";
import { prisma } from "../../utils/db";
import { loadScenario, startLidarrReplay, type Exchange, type LidarrReplay } from "../../__tests__/helpers/lidarrReplay";
import { useLidarr, useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { lidarrService } from "../lidarr";
import { liveEventId, recoverMissedEvents } from "../lidarrHistoryRecovery";
import { lidarrEventId, webhookEventStore } from "../webhookEventStore";
import { processStoredEvent } from "../webhookHandlers";

const USER = "history_recovery_user";
const recorded = loadScenario("missing-tracks");
const grab = recorded.webhooks.find((w) => w.eventType === "Grab")!.payload;
const grabbedAt = new Date((recorded.exchanges.find((e) => e.path.includes("eventType=1&"))!.response as any[])[0].date);
const grabId = lidarrEventId(grab, grabbedAt);
const importFailure = recorded.webhooks.find((w) => w.eventType === "ImportFailure")!.payload;
const failedAt = new Date((recorded.exchanges.find((e) => e.path.includes("/history/since") && e.path.includes("eventType=7"))!.response as any[])[0].date);
const historyRead = recorded.exchanges.find((e) => e.path.includes("/history/since") && e.path.includes("eventType=7"))!;

let lidarr: LidarrReplay;

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(async () => {
    await prisma.webhookEvent.deleteMany({ where: { source: "lidarr" } });
    lidarr = await startLidarrReplay(recorded);
    lidarr.at(historyRead.seq);
});

afterEach(async () => {
    await lidarr.close();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.handledDownload.deleteMany({ where: { downloadId: grab.downloadId } });
});

afterAll(async () => {
    await useNoLidarr();
    await prisma.webhookEvent.deleteMany({ where: { source: "lidarr" } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

const waitingJob = (createdAt = new Date()) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Brad Sucks - Guess Who’s a Mess", type: "album", status: "processing",
            targetMbid: grab.albums[0].mbId, lidarrAlbumId: grab.albums[0].id, createdAt, attempts: 1,
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" },
        },
    });

it("links the job to a grab whose webhook never arrived, under the grab's own event id, once", async () => {
    const job = await waitingJob();

    expect(await recoverMissedEvents(lidarr.url, "key")).toBe(2);
    expect(await recoverMissedEvents(lidarr.url, "key")).toBe(0);

    const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.lidarrRef).toBe(grab.downloadId);
    expect(row.attempts).toBe(1);
    expect(await prisma.webhookEvent.findUnique({ where: { eventId: grabId } })).not.toBeNull();
});

it("leaves an event the webhook already delivered alone", async () => {
    await prisma.webhookEvent.create({
        data: { eventId: grabId, source: "lidarr", eventType: "Grab", payload: grab, processed: true },
    });
    expect(await recoverMissedEvents(lidarr.url, "key")).toBe(1);
});

describe("a download grabbed again", () => {
    const refOf = async (id: string) => (await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).lidarrRef;
    const storedGrab = (eventId: string, createdAt: Date, payload: object = grab) =>
        prisma.webhookEvent.create({ data: { eventId, source: "lidarr", eventType: "Grab", payload, processed: true, createdAt } });
    const dayBefore = new Date(grabbedAt.getTime() - 86_400_000);

    it("recovers a re-grab of the same hash a day after the first grab was stored", async () => {
        await storedGrab(lidarrEventId(grab, dayBefore), dayBefore);
        const job = await waitingJob();

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(2);

        expect(await refOf(job.id)).toBe(grab.downloadId);
        expect(await prisma.webhookEvent.count({ where: { eventType: "Grab", source: "lidarr" } })).toBe(2);
    });

    it("recovers a re-grab a minute after the first, whose webhook was taken for the first's repeat", async () => {
        const first = new Date(grabbedAt.getTime() - 60_000);
        await storedGrab(lidarrEventId(grab, first), new Date(first.getTime() + 1_000));
        const job = await waitingJob();

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(2);

        expect(await refOf(job.id)).toBe(grab.downloadId);
    });

    it("recovers a re-grab of a download whose earlier grab was stored before event ids carried the time", async () => {
        await storedGrab(`lidarr-Grab-${grab.downloadId}`, dayBefore);
        const job = await waitingJob();

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(2);

        expect(await refOf(job.id)).toBe(grab.downloadId);
    });

    it("leaves a grab the webhook stored without the time, within moments of Lidarr recording it", async () => {
        await storedGrab(`lidarr-Grab-${grab.downloadId}`, new Date(grabbedAt.getTime() + 3_000));
        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(1);
        expect(await prisma.webhookEvent.count({ where: { eventType: "Grab", source: "lidarr" } })).toBe(1);
    });

    it("leaves a grab recovered before event ids carried the time, which names the time Lidarr recorded", async () => {
        await storedGrab(`lidarr-Grab-${grab.downloadId}`, new Date(grabbedAt.getTime() + 3_600_000), {
            ...grab, heardAt: grabbedAt.toISOString(),
        });
        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(1);
        expect(await prisma.webhookEvent.count({ where: { eventType: "Grab", source: "lidarr" } })).toBe(1);
    });

    const storedFailure = (eventId: string, createdAt: Date) =>
        prisma.webhookEvent.create({ data: { eventId, source: "lidarr", eventType: "ImportFailure", payload: importFailure, processed: true, createdAt } });
    const failures = () => prisma.webhookEvent.count({ where: { eventType: "ImportFailure", source: "lidarr" } });

    it("recovers an import failure of a download whose earlier failure was stored a day before", async () => {
        await storedFailure(lidarrEventId(importFailure, dayBefore), dayBefore);

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(2);
        expect(await failures()).toBe(2);
    });

    it("recovers an import failure of a download whose earlier failure was stored before event ids carried the time", async () => {
        await storedFailure(lidarrEventId(importFailure), dayBefore);

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(2);
        expect(await failures()).toBe(2);
    });

    it("leaves an import failure the webhook stored without the time, within moments of Lidarr recording it", async () => {
        await storedFailure(lidarrEventId(importFailure), new Date(failedAt.getTime() + 3_000));

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(1);
        expect(await failures()).toBe(1);
    });

    it("recovers once more, dated, an import failure stored without the time long after Lidarr recorded it", async () => {
        await storedFailure(lidarrEventId(importFailure), new Date(failedAt.getTime() + 3_600_000));

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(2);
        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(0);
        expect(await failures()).toBe(2);
    });

    it("leaves an import failure the webhook stored under its dated id", async () => {
        await storedFailure(lidarrEventId(importFailure, failedAt), failedAt);

        expect(await recoverMissedEvents(lidarr.url, "key")).toBe(1);
        expect(await failures()).toBe(1);
    });

    describe("a download failure", () => {
        const downloadFailure = { eventType: "DownloadFailure", downloadId: "failed-download" };
        const failedRead = { ...historyRead, path: historyRead.path.replace("eventType=7", "eventType=4") };
        const failureRecord = (id: number, date: Date) => ({
            ...(historyRead.response as any[])[0], id, downloadId: downloadFailure.downloadId, date: date.toISOString(),
        });
        const stored = () => prisma.webhookEvent.findMany({ where: { eventType: "DownloadFailure", source: "lidarr" } });
        const failedTwice = [failureRecord(900, failedAt), failureRecord(901, new Date(failedAt.getTime() + 600_000))];

        it("is stored under its dated id, each time Lidarr recorded it", async () => {
            const restore = lidarr.answerFrom([{ ...failedRead, response: failedTwice }]);
            await recoverMissedEvents(lidarr.url, "key");
            restore();

            expect((await stored()).map((r) => r.eventId).sort()).toEqual(
                failedTwice.map((r) => lidarrEventId(downloadFailure, new Date(r.date))).sort()
            );
        });

        it("is left alone when the webhook stored it under its dated id", async () => {
            await prisma.webhookEvent.create({
                data: {
                    eventId: lidarrEventId(downloadFailure, failedAt), source: "lidarr", eventType: "DownloadFailure",
                    payload: downloadFailure, processed: true, createdAt: failedAt,
                },
            });
            const restore = lidarr.answerFrom([{ ...failedRead, response: [failedTwice[0]] }]);
            await recoverMissedEvents(lidarr.url, "key");
            restore();

            expect(await stored()).toHaveLength(1);
        });
    });

    it("stores a recovered import failure under its dated id", async () => {
        await recoverMissedEvents(lidarr.url, "key");
        expect(await prisma.webhookEvent.findUnique({ where: { eventId: lidarrEventId(importFailure, failedAt) } })).not.toBeNull();
    });

    it("recovers two grabs of one hash in one read as two events, each listing its own albums and time", async () => {
        const first = recorded.exchanges.find((e) => e.path.includes("eventType=1&"))!;
        const [record] = first.response as any[];
        const later = new Date(grabbedAt.getTime() + 600_000);
        const twice = { ...first, response: [record, { ...record, id: record.id + 1, date: later.toISOString() }] };
        const restore = lidarr.answerFrom([twice]);

        await recoverMissedEvents(lidarr.url, "key");
        restore();

        const rows = await prisma.webhookEvent.findMany({ where: { eventType: "Grab", source: "lidarr" }, orderBy: { createdAt: "asc" } });
        expect(rows.map((r) => r.eventId).sort()).toEqual(
            [lidarrEventId(grab, grabbedAt), lidarrEventId(grab, later)].sort()
        );
        expect(rows.map((r) => (r.payload as any).heardAt).sort()).toEqual([grabbedAt.toISOString(), later.toISOString()]);
    });
});

it("reads back to the oldest active download when it started before the newest event", async () => {
    const started = new Date(Date.now() - 3 * 3600_000);
    await waitingJob(started);
    await prisma.webhookEvent.create({
        data: { eventId: "lidarr-newest", source: "lidarr", eventType: "Test", payload: {}, processed: true },
    });

    await recoverMissedEvents(lidarr.url, "key");

    const read = lidarr.asked.find((a) => a.path.includes("/history/since"))!;
    const since = new Date(new URLSearchParams(read.path.split("?")[1]).get("date")!);
    expect(since.getTime()).toBeLessThanOrEqual(started.getTime());
});

describe("a recovered grab is heard when Lidarr grabbed it", () => {
    const claim = (createdAt: Date) =>
        prisma.handledDownload.create({ data: { downloadId: grab.downloadId, reason: "cancelled", createdAt } });
    const refOf = async (id: string) => (await prisma.downloadJob.findUniqueOrThrow({ where: { id } })).lidarrRef;

    it("is refused when Kima removed the download after the grab and before recovery", async () => {
        const job = await waitingJob();
        await claim(new Date(grabbedAt.getTime() + 3600_000));

        await recoverMissedEvents(lidarr.url, "key");

        expect(await refOf(job.id)).toBeNull();
        expect(await prisma.handledDownload.count({ where: { downloadId: grab.downloadId } })).toBe(1);
    });

    it("is taken when the removal was of an earlier grab, and that claim is forgotten", async () => {
        const job = await waitingJob();
        await claim(new Date(grabbedAt.getTime() - 3600_000));

        await recoverMissedEvents(lidarr.url, "key");

        expect(await refOf(job.id)).toBe(grab.downloadId);
        expect(await prisma.handledDownload.count({ where: { downloadId: grab.downloadId } })).toBe(0);
    });

    it("is taken when Kima removed the first grab of the hash, which is stored, before Lidarr grabbed it again", async () => {
        const first = new Date(grabbedAt.getTime() - 86_400_000);
        await prisma.webhookEvent.create({
            data: { eventId: lidarrEventId(grab, first), source: "lidarr", eventType: "Grab", payload: grab, processed: true, createdAt: first },
        });
        const job = await waitingJob();
        await claim(new Date(grabbedAt.getTime() - 3600_000));

        await recoverMissedEvents(lidarr.url, "key");

        expect(await refOf(job.id)).toBe(grab.downloadId);
        expect(await prisma.handledDownload.count({ where: { downloadId: grab.downloadId } })).toBe(0);
    });

    it("is judged at the same time when reconciliation replays the stored event", async () => {
        const job = await waitingJob();
        await claim(new Date(grabbedAt.getTime() + 3600_000));
        await recoverMissedEvents(lidarr.url, "key");
        await prisma.webhookEvent.update({ where: { eventId: grabId }, data: { processed: false } });

        for (const event of await webhookEventStore.getUnprocessedEvents("lidarr")) await processStoredEvent(event);

        expect(await refOf(job.id)).toBeNull();
    });

    it.each([["later than it was stored", "2099-01-01T00:00:00Z"], ["not a date", "yesterday"], ["not text", 0 as any]])(
        "is heard when stored if its recorded time is %s",
        async (_why, heardAt) => {
            const job = await waitingJob();
            const event = await prisma.webhookEvent.create({
                data: {
                    eventId: grabId, source: "lidarr", eventType: "Grab",
                    payload: { ...grab, heardAt },
                },
            });
            await claim(new Date(event.createdAt.getTime() + 1000));

            await processStoredEvent(event as any);

            expect(await refOf(job.id)).toBeNull();
        }
    );
});

describe("a bundle's history", () => {
    const bundle = loadScenario("bundle");
    const bundleGrab = bundle.webhooks.find((w) => w.eventType === "Grab")!.payload;
    const bundleGrabbedAt = new Date(
        (bundle.exchanges.find((e) => e.path.includes("eventType=1&"))!.response as any[]).find((r) => r.downloadId === bundleGrab.downloadId).date
    );
    const sinceOf = (type: number) => bundle.exchanges.find((e) => e.path.includes("/history/since") && e.path.includes(`eventType=${type}&`))!;
    const importedAt = (albumId: number) =>
        new Date((sinceOf(8).response as any[]).find((r) => r.downloadId === bundleGrab.downloadId && r.albumId === albumId).date);
    const lastSeq = Math.max(...bundle.exchanges.map((e) => e.seq));
    const stored = (id: string) => prisma.webhookEvent.findUniqueOrThrow({ where: { eventId: id } });

    // The setup download that brought the owned album was imported, and its
    // events stored, before the bundle; the live server had them already.
    const earlier = (type: number) =>
        (bundle.exchanges.find((e) => e.path.includes("/history/since") && e.path.includes(`eventType=${type}&`))!.response as any[])
            .filter((record) => record.downloadId !== bundleGrab.downloadId);

    beforeEach(async () => {
        await lidarr.close();
        lidarr = await startLidarrReplay(bundle);
        lidarr.at(lastSeq);
        for (const [eventType, record] of [
            ...earlier(1).map((r) => ["Grab", r] as const),
            ...earlier(8).map((r) => ["Download", r] as const),
        ]) {
            const eventId = lidarrEventId({ eventType, downloadId: record.downloadId, album: { id: record.albumId } }, new Date(record.date));
            await prisma.webhookEvent.upsert({
                where: { eventId },
                create: { eventId, source: "lidarr", eventType, payload: {}, processed: true },
                update: {},
            });
        }
    });

    it("recovers the grab once, listing every album, and each import with that album's own files", async () => {
        await recoverMissedEvents(lidarr.url, "key");

        const recoveredGrab = (await stored(lidarrEventId(bundleGrab, bundleGrabbedAt))).payload as any;
        expect(recoveredGrab.albums.map((a: any) => a.id).sort()).toEqual(bundleGrab.albums.map((a: any) => a.id).sort());
        for (const album of bundleGrab.albums) {
            const recorded = bundle.webhooks.find((w) => w.eventType === "Download" && w.payload.album.id === album.id)!.payload;
            const recovered = (await stored(lidarrEventId(recorded, importedAt(album.id)))).payload as any;
            expect(recovered.trackFiles).toHaveLength(recorded.trackFiles.length);
        }
    });

    // The recorded bundle, grabbed a moment ago: its records keep the gaps they were written with. Lidarr's reads for
    // the grab and for the import of `album`, as the live route and recovery ask for them.
    const shift = () => Math.floor((Date.now() - 20_000 - bundleGrabbedAt.getTime()) / 1000) * 1000;
    const recentReads = (moved: number): Exchange[] => {
        const move = (r: any) =>
            r.downloadId !== bundleGrab.downloadId ? r : { ...r, date: new Date(new Date(r.date).getTime() + moved).toISOString() };
        const liveRead = bundle.exchanges.find((e) => e.path.includes(`pageSize=100&eventType=1&downloadId=${bundleGrab.downloadId}`))!;
        const importsRead = (e: Exchange): Exchange => ({
            ...liveRead,
            path: liveRead.path.replace("eventType=1", "eventType=8"),
            response: { ...(liveRead.response as object), totalRecords: 2, records: (e.response as any[]).filter((r) => r.downloadId === bundleGrab.downloadId) },
        });
        const reads = [liveRead, importsRead(sinceOf(8)), sinceOf(1), sinceOf(8)];
        return reads.map((e) => ({
            ...e,
            response: Array.isArray(e.response) ? e.response.map(move) : { ...(e.response as any), records: (e.response as any).records.map(move) },
        }));
    };
    const importPayload = (albumId: number) => bundle.webhooks.find((w) => w.eventType === "Download" && w.payload.album.id === albumId)!.payload;
    const eventsOf = (eventType: string, payload: any) =>
        prisma.webhookEvent.findMany({ where: { eventType, eventId: { startsWith: lidarrEventId(payload) } } });

    describe.each([
        ["grab", "Grab", () => bundleGrab, (moved: number) => new Date(bundleGrabbedAt.getTime() + moved)],
        ["import", "Download", () => importPayload(bundleGrab.albums[0].id), (moved: number) => new Date(importedAt(bundleGrab.albums[0].id).getTime() + moved)],
    ])("a bundle's %s", (_what, eventType, payloadOf, dateOf) => {
        it("is handled once whether its webhook or its history reaches Kima first", async () => {
            const moved = shift();
            const restore = lidarr.answerFrom(recentReads(moved));
            await useLidarr(lidarr.url);
            try {
                const payload = payloadOf();
                const id = await liveEventId(payload);
                expect(id).toBe(lidarrEventId(payload, dateOf(moved)));
                const { created } = await webhookEventStore.storeEvent("lidarr", eventType, payload, id);
                expect(created).toBe(true);

                await recoverMissedEvents(lidarr.url, "key");

                expect((await eventsOf(eventType, payload)).map((r) => r.eventId)).toEqual([id]);
            } finally {
                restore();
                await useNoLidarr();
            }
        });

        it("is handled once when its history reaches Kima before its webhook", async () => {
            const restore = lidarr.answerFrom(recentReads(shift()));
            await useLidarr(lidarr.url);
            try {
                await recoverMissedEvents(lidarr.url, "key");
                const payload = payloadOf();
                const { created } = await webhookEventStore.storeEvent("lidarr", eventType, payload, await liveEventId(payload));

                expect(created).toBe(false);
                expect(await eventsOf(eventType, payload)).toHaveLength(1);
            } finally {
                restore();
                await useNoLidarr();
            }
        });
    });

    it("reads Lidarr's file history only for imports it has not stored yet", async () => {
        await recoverMissedEvents(lidarr.url, "key");
        const reads = () => lidarr.asked.filter((a) => a.path.includes("eventType=3")).length;
        const before = reads();

        await recoverMissedEvents(lidarr.url, "key");
        expect(reads()).toBe(before);
    });
});

describe("a download's grab history of more than one page", () => {
    const bundle = loadScenario("bundle");
    const read = bundle.exchanges.find((e) => e.path.includes("pageSize=100&eventType=1&downloadId="))!;
    const page = (n: number, albumId: number, count: number): Exchange => ({
        ...read,
        path: read.path.replace("page=1", `page=${n}`).replace(/downloadId=.*/, `downloadId=${grab.downloadId}`),
        response: {
            ...(read.response as object), page: n, totalRecords: 101,
            records: Array.from({ length: count }, (_, i) => ({ ...(read.response as any).records[0], id: n * 1000 + i, albumId, downloadId: grab.downloadId })),
        },
    });

    it("is judged a bundle by an album only the second page lists, so the release is not marked failed", async () => {
        const restore = lidarr.answerFrom([page(1, 1, 100), page(2, 2, 1)]);
        await useLidarr(lidarr.url);
        try {
            expect(await lidarrService.markDownloadFailed(grab.downloadId)).toBe(false);
            expect(lidarr.asked.some((a) => a.method === "POST")).toBe(false);
        } finally {
            restore();
            await useNoLidarr();
        }
    });
});

describe("the id a grab webhook is stored under, read against Lidarr's own clock", () => {
    const recordedRecord = (loadScenario("bundle").exchanges.find((e) => e.path.includes("pageSize=100&eventType=1&downloadId="))!
        .response as any).records[0];
    let server: http.Server;

    // A Lidarr whose clock runs `aheadMs` from Kima's: its history dates and its reply's `Date` both say so.
    const lidarrAhead = async (aheadMs: number, grabbedAgoMs: number) => {
        const now = Date.now() + aheadMs;
        const date = new Date(Math.floor((now - grabbedAgoMs) / 1000) * 1000);
        server = http.createServer((_req, res) => {
            res.writeHead(200, {
                "content-type": "application/json",
                "x-application-version": "2.0.0",
                date: new Date(now).toUTCString(),
            });
            res.end(JSON.stringify({ records: [{ ...recordedRecord, downloadId: grab.downloadId, date: date.toISOString() }] }));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        await useLidarr(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        return date;
    };

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
        await useNoLidarr();
    });

    it("names the grab by its date when Lidarr's clock runs ten minutes ahead of Kima's", async () => {
        const date = await lidarrAhead(10 * 60_000, 20_000);
        expect(await liveEventId(grab)).toBe(lidarrEventId(grab, date));
    });

    it("names the grab by its date when Lidarr's clock runs ten minutes behind Kima's", async () => {
        const date = await lidarrAhead(-10 * 60_000, 20_000);
        expect(await liveEventId(grab)).toBe(lidarrEventId(grab, date));
    });

    it("names no grab Lidarr recorded long before, whatever its clock says", async () => {
        await lidarrAhead(10 * 60_000, 30 * 60_000);
        expect(await liveEventId(grab)).toBeUndefined();
    });
});

describe("the id an import or failure webhook is stored under", () => {
    const record = (loadScenario("bundle").exchanges.find((e) => e.path.includes("pageSize=100&eventType=1&downloadId="))!
        .response as any).records[0];
    const whole = (ms: number) => new Date(Math.floor((Date.now() - ms) / 1000) * 1000);
    const recent = whole(20_000);
    const old = whole(30 * 60_000);
    let server: http.Server;

    // Album 1 was recorded long ago, album 2 just now.
    beforeEach(async () => {
        server = http.createServer((_req, res) => {
            res.writeHead(200, { "content-type": "application/json", "x-application-version": "2.0.0", date: new Date().toUTCString() });
            res.end(JSON.stringify({
                records: [
                    { ...record, albumId: 1, date: old.toISOString() },
                    { ...record, albumId: 2, date: recent.toISOString() },
                ],
            }));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        await useLidarr(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
        await useNoLidarr();
    });

    it.each(["Download", "ImportFailure"])("dates a %s by its own album's record, not another album's", async (eventType) => {
        const forAlbum = (id: number) => ({ eventType, downloadId: "bundle-download", album: { id } });

        expect(await liveEventId(forAlbum(2))).toBe(lidarrEventId(forAlbum(2), recent));
        expect(await liveEventId(forAlbum(1))).toBeUndefined();
    });

    it("dates a DownloadFailure, which names no album, by the download's newest record", async () => {
        const failure = { eventType: "DownloadFailure", downloadId: "bundle-download" };
        expect(await liveEventId(failure)).toBe(lidarrEventId(failure, recent));
    });
});
