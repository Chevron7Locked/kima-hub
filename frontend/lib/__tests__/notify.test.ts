import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const createNotification = vi.fn();
vi.mock("@/lib/api", () => ({ api: { createNotification: (...a: unknown[]) => createNotification(...a) } }));

import { notify, forgetUnrecordedNotifications } from "../notify";

beforeEach(() => {
    createNotification.mockReset().mockResolvedValue({ id: "n1" });
});

it("sends the group key it was given, so a repeat under it replaces the row", async () => {
    notify.error("could not save 3 songs", { groupKey: "save-songs" });
    await Promise.resolve();
    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: "error", title: "could not save 3 songs", groupKey: "save-songs" }));
});

it("sends no group key when none is given, so the title keys the row", async () => {
    notify.info("saved");
    await Promise.resolve();
    expect(createNotification.mock.calls[0][0].groupKey).toBeUndefined();
});

describe("while the server is not answering", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); forgetUnrecordedNotifications(); });

    it("sends the row again once the server answers, and records it exactly once", async () => {
        const rows: string[] = [];
        let up = false;
        createNotification.mockImplementation(async (body: { groupKey: string }) => {
            if (!up) throw Object.assign(new Error("server error"), { status: 500 });
            rows.push(body.groupKey);
            return { id: "n1" };
        });
        notify.error("the library scan didn't finish", { groupKey: "library-scan-failed" });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(rows).toEqual([]);
        up = true;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(rows).toEqual(["library-scan-failed"]);
    });

    it("sends only the newest row under one key at each retry", async () => {
        const down = Object.assign(new Error("server error"), { status: 500 });
        createNotification.mockRejectedValue(down);
        notify.error("first", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(500);
        notify.error("second", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(0);
        createNotification.mockClear();
        await vi.advanceTimersByTimeAsync(2000);
        expect(createNotification.mock.calls.map((c) => c[0].title)).toEqual(["second"]);
        createNotification.mockResolvedValue({ id: "n1" });
        createNotification.mockClear();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createNotification.mock.calls.map((c) => c[0].title)).toEqual(["second"]);
    });

    it("never lets an older row land after a newer one under the same key", async () => {
        const writes: string[] = [];
        let releaseFirst!: () => void;
        createNotification.mockImplementationOnce(
            (body: { title: string }) => new Promise((resolve) => {
                releaseFirst = () => { writes.push(body.title); resolve({ id: "n1" }); };
            }),
        );
        createNotification.mockImplementation(async (body: { title: string }) => {
            writes.push(body.title);
            return { id: "n1" };
        });
        notify.error("older", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(0);
        notify.error("newer", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(0);
        expect(createNotification).toHaveBeenCalledTimes(1);
        releaseFirst();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(writes).toEqual(["older", "newer"]);
        expect(createNotification).toHaveBeenCalledTimes(2);
    });

    it("does not post a superseded row after its request fails", async () => {
        let failFirst!: () => void;
        createNotification.mockImplementationOnce(
            () => new Promise((_, reject) => { failFirst = () => reject(Object.assign(new Error("down"), { status: 500 })); }),
        );
        notify.error("older", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(0);
        notify.error("newer", { groupKey: "k" });
        failFirst();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createNotification.mock.calls.map((c) => c[0].title)).toEqual(["older", "newer"]);
    });

    it("never posts a row that was replaced while it waited behind an in-flight one", async () => {
        let releaseFirst!: () => void;
        createNotification.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve({ id: "n1" }); }));
        notify.error("first", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(0);
        notify.error("middle", { groupKey: "k" });
        notify.error("last", { groupKey: "k" });
        releaseFirst();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createNotification.mock.calls.map((c) => c[0].title)).toEqual(["first", "last"]);
    });

    it("treats a refusal with no reason as worth another try", async () => {
        createNotification.mockRejectedValueOnce(null);
        notify.info("blank");
        await vi.advanceTimersByTimeAsync(5000);
        expect(createNotification).toHaveBeenCalledTimes(2);
    });

    it("keeps sending a key after one send blew up", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        createNotification.mockImplementationOnce(() => { throw new Error("boom"); });
        notify.error("odd", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(0);
        notify.error("next", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createNotification.mock.calls.map((c) => c[0].title)).toEqual(["odd", "next"]);
    });

    it("gives up after its tries, and logs once", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        createNotification.mockRejectedValue(Object.assign(new Error("server error"), { status: 503 }));
        notify.info("lost");
        await vi.advanceTimersByTimeAsync(600_000);
        expect(createNotification).toHaveBeenCalledTimes(9);
        expect(log).toHaveBeenCalledTimes(1);
    });

    it("does not retry a refusal the server would repeat", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        createNotification.mockRejectedValue(Object.assign(new Error("bad"), { status: 400 }));
        notify.info("refused");
        await vi.advanceTimersByTimeAsync(600_000);
        expect(createNotification).toHaveBeenCalledTimes(1);
    });

    it("retries a too-many-requests answer", async () => {
        createNotification.mockRejectedValueOnce(Object.assign(new Error("slow"), { status: 429 }));
        notify.info("busy");
        await vi.advanceTimersByTimeAsync(5000);
        expect(createNotification).toHaveBeenCalledTimes(2);
    });

    it("drops waiting rows when told to, so the next person does not get them", async () => {
        createNotification.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        notify.info("left behind");
        await vi.advanceTimersByTimeAsync(0);
        createNotification.mockClear();
        forgetUnrecordedNotifications();
        await vi.advanceTimersByTimeAsync(600_000);
        expect(createNotification).not.toHaveBeenCalled();
    });
});
