import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const createNotification = vi.fn();
vi.mock("@/lib/api", () => ({ api: { createNotification: (...a: unknown[]) => createNotification(...a) } }));

import { notify, forgetUnrecordedNotifications } from "../notify";

beforeEach(() => {
    createNotification.mockReset().mockResolvedValue({ id: "n1" });
});

it("sends the group key it was given, so a repeat under it replaces the row", () => {
    notify.error("could not save 3 songs", { groupKey: "save-songs" });
    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: "error", title: "could not save 3 songs", groupKey: "save-songs" }));
});

it("sends no group key when none is given, so the title keys the row", () => {
    notify.info("saved");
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

    it("keeps only the newest row under one key, sent once per retry", async () => {
        const down = Object.assign(new Error("server error"), { status: 500 });
        createNotification.mockRejectedValue(down);
        notify.error("first", { groupKey: "k" });
        await vi.advanceTimersByTimeAsync(500);
        notify.error("second", { groupKey: "k" });
        createNotification.mockClear();
        await vi.advanceTimersByTimeAsync(2000);
        expect(createNotification.mock.calls.map((c) => c[0].title)).toEqual(["second"]);
        createNotification.mockResolvedValue({ id: "n1" });
        createNotification.mockClear();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createNotification.mock.calls.map((c) => c[0].title)).toEqual(["second"]);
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
        createNotification.mockClear();
        forgetUnrecordedNotifications();
        await vi.advanceTimersByTimeAsync(600_000);
        expect(createNotification).not.toHaveBeenCalled();
    });
});
