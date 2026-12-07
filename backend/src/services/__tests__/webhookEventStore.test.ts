/**
 * The webhook event store on the real test database: each event is stored
 * once, a repeat comes back as the stored row, Lidarr events are keyed by
 * type, download id and the time Lidarr recorded them, and processing state, retries and
 * cleanup act on the rows.
 */

import { prisma } from "../../utils/db";
import { lidarrEventId, webhookEventStore } from "../webhookEventStore";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const SOURCE = "store-test";
const grab = (downloadId: string) => ({ eventType: "Grab", downloadId, albums: [{ id: 4, title: "Guess Who’s a Mess" }] });

const clean = () => prisma.webhookEvent.deleteMany({ where: { source: { in: [SOURCE, "lidarr"] }, eventId: { contains: "store-test" } } });

beforeEach(clean);
afterAll(async () => {
    await clean();
    await prisma.webhookEvent.deleteMany({ where: { source: SOURCE } });
    await closeEngineConnections();
});

it("stores a new event once and hands a repeat back as the stored row", async () => {
    const first = await webhookEventStore.storeEvent(SOURCE, "Test", { eventType: "Test", note: "store-test" });
    const again = await webhookEventStore.storeEvent(SOURCE, "Test", { eventType: "Test", note: "store-test" });

    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.event.id).toBe(first.event.id);
    expect(await prisma.webhookEvent.count({ where: { source: SOURCE } })).toBe(1);
});

it("keys a Lidarr event by its type and download id, and an import by its album too", async () => {
    const grabbed = await webhookEventStore.storeEvent("lidarr", "Grab", grab("store-test-dl-1"));
    const imported = (album: number) =>
        webhookEventStore.storeEvent("lidarr", "Download", { eventType: "Download", downloadId: "store-test-dl-1", album: { id: album } });
    const first = await imported(4);
    const second = await imported(5);
    const repeat = await webhookEventStore.storeEvent("lidarr", "Grab", grab("store-test-dl-1"));

    expect(grabbed.event.eventId).toBe("lidarr-Grab-store-test-dl-1");
    expect(first.event.eventId).toBe("lidarr-Download-store-test-dl-1-4");
    expect(second.created).toBe(true);
    expect((await imported(4)).created).toBe(false);
    expect(repeat.created).toBe(false);
});

describe("a Lidarr event, told from another of the same download by the time Lidarr recorded it", () => {
    const at = new Date("2026-12-01T10:00:00.000Z");
    const imported = (album: number) => ({ eventType: "Download", downloadId: "store-test-dl-2", album: { id: album } });
    const failed = { eventType: "DownloadFailure", downloadId: "store-test-dl-2" };
    const store = (eventId: string, createdAt: Date, payload: any = grab("store-test-dl-2")) =>
        prisma.webhookEvent.create({ data: { eventId, source: "lidarr", eventType: payload.eventType, payload, createdAt } });

    it("is stored under its dated id, and only the event at that time is found", async () => {
        const payload = grab("store-test-dl-2");
        await store(lidarrEventId(payload, at), at);

        expect(lidarrEventId(payload, at)).toBe("lidarr-Grab-store-test-dl-2-2026-12-01T10:00:00.000Z");
        expect(await webhookEventStore.lidarrEventStored(payload, at)).toBe(true);
        expect(await webhookEventStore.lidarrEventStored(payload, new Date(at.getTime() + 86_400_000))).toBe(false);
    });

    it.each([
        ["an import", imported(4), "lidarr-Download-store-test-dl-2-4-2026-12-01T10:00:00.000Z"],
        ["a download failure", failed, "lidarr-DownloadFailure-store-test-dl-2-2026-12-01T10:00:00.000Z"],
    ])("puts the time after the album of %s", async (_what, payload, eventId) => {
        expect(lidarrEventId(payload, at)).toBe(eventId);
        await store(eventId, at, payload);

        expect(await webhookEventStore.lidarrEventStored(payload, at)).toBe(true);
        expect(await webhookEventStore.lidarrEventStored(payload, new Date(at.getTime() + 86_400_000))).toBe(false);
    });

    it("keeps an import of another album of the download apart", async () => {
        await store(lidarrEventId(imported(4), at), at, imported(4));
        expect(await webhookEventStore.lidarrEventStored(imported(5), at)).toBe(false);
    });

    it("is found under the undated id when that row arrived within moments of it, or names its time", async () => {
        await store("lidarr-Grab-store-test-dl-2", new Date(at.getTime() + 90_000));
        expect(await webhookEventStore.lidarrEventStored(grab("store-test-dl-2"), at)).toBe(true);
        expect(await webhookEventStore.lidarrEventStored(grab("store-test-dl-2"), new Date(at.getTime() - 86_400_000))).toBe(false);

        await prisma.webhookEvent.deleteMany({ where: { eventId: "lidarr-Grab-store-test-dl-2" } });
        const later = new Date(at.getTime() + 3_600_000);
        await store("lidarr-Grab-store-test-dl-2", later, { ...grab("store-test-dl-2"), heardAt: at.toISOString() });
        expect(await webhookEventStore.lidarrEventStored(grab("store-test-dl-2"), at)).toBe(true);
        expect(await webhookEventStore.lidarrEventStored(grab("store-test-dl-2"), new Date(at.getTime() + 1_000_000))).toBe(false);
    });

    it("finds an import stored undated before ids carried the time, when it arrived within moments of it", async () => {
        await store("lidarr-Download-store-test-dl-2-4", new Date(at.getTime() + 30_000), imported(4));
        expect(await webhookEventStore.lidarrEventStored(imported(4), at)).toBe(true);
        expect(await webhookEventStore.lidarrEventStored(imported(4), new Date(at.getTime() + 86_400_000))).toBe(false);
    });

    it("is not found when the row's arrival is further from it than that", async () => {
        await store("lidarr-Grab-store-test-dl-2", new Date(at.getTime() + 150_000));
        expect(await webhookEventStore.lidarrEventStored(grab("store-test-dl-2"), at)).toBe(false);
    });

    it("is found by its undated id when no time is given", async () => {
        await store("lidarr-DownloadFailure-store-test-dl-2", at, failed);
        expect(await webhookEventStore.lidarrEventStored(failed)).toBe(true);
        expect(await webhookEventStore.lidarrEventStored(grab("store-test-dl-2"))).toBe(false);
    });
});

it("keys any other event by a hash of its payload", async () => {
    const { event } = await webhookEventStore.storeEvent(SOURCE, "Test", { eventType: "Test", note: "store-test hash" });
    expect(event.eventId).toMatch(/^store-test-[0-9a-f]{16}$/);
});

it("records processing, failures and retries on the row", async () => {
    const { event } = await webhookEventStore.storeEvent(SOURCE, "Test", { eventType: "Test", note: "store-test state" });

    await webhookEventStore.markFailed(event.id, "Lidarr timed out");
    await webhookEventStore.markFailed(event.id, "Lidarr timed out again");
    let row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(row.retryCount).toBe(2);
    expect(row.error).toBe("Lidarr timed out again");
    expect((await webhookEventStore.getUnprocessedEvents(SOURCE, 3)).map((e) => e.id)).toEqual([event.id]);
    expect(await webhookEventStore.getUnprocessedEvents(SOURCE, 2)).toEqual([]);

    await webhookEventStore.markProcessed(event.id, "job-1");
    row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(row.processed).toBe(true);
    expect(row.processedAt).toBeInstanceOf(Date);
    expect(row.correlationId).toBe("job-1");
    expect(await webhookEventStore.getUnprocessedEvents(SOURCE)).toEqual([]);
});

it("leaves an event stored moments ago to the route still processing it", async () => {
    const { event } = await webhookEventStore.storeEvent(SOURCE, "Test", { eventType: "Test", note: "store-test fresh" });
    expect(await webhookEventStore.getUnprocessedEvents(SOURCE, 3, 60_000)).toEqual([]);
    expect((await webhookEventStore.getUnprocessedEvents(SOURCE, 3, 0)).map((e) => e.id)).toEqual([event.id]);
});

it("deletes events older than the cutoff whether processed or not", async () => {
    const old = await webhookEventStore.storeEvent(SOURCE, "Test", { eventType: "Test", note: "store-test old" });
    const fresh = await webhookEventStore.storeEvent(SOURCE, "Test", { eventType: "Test", note: "store-test new" });
    await prisma.webhookEvent.update({ where: { id: old.event.id }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });

    expect(await webhookEventStore.cleanupOldEvents(30)).toBeGreaterThanOrEqual(1);
    expect(await prisma.webhookEvent.findUnique({ where: { id: old.event.id } })).toBeNull();
    expect(await prisma.webhookEvent.findUnique({ where: { id: fresh.event.id } })).not.toBeNull();
});
