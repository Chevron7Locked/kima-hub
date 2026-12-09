// A scan this request queued leaves its failure to the server's tray row; one it joined, which the server may file no
// row for, is reported under the server's key. A scan whose status cannot be read stops the button and waits.
// A refused scan says "only an admin" from the reply's status (403), never from words in the message.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const { scanLibrary, notifyError } = vi.hoisted(() => ({ scanLibrary: vi.fn(), notifyError: vi.fn() }));
const { getScanStatus } = vi.hoisted(() => ({ getScanStatus: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { scanLibrary, getScanStatus } }));
vi.mock("@/lib/notify", () => ({ notify: { error: notifyError } }));

import { useLibrarySync } from "../useLibrarySync";

const dom = mountHost();

function refusal(message: string, status?: number) {
    return Object.assign(new Error(message), { status });
}

async function syncOnce() {
    let sync!: () => Promise<boolean>;
    function Probe() {
        sync = useLibrarySync().sync;
        return null;
    }
    await act(async () =>
        dom.root.render(
            <QueryClientProvider client={new QueryClient()}>
                <Probe />
            </QueryClientProvider>,
        ),
    );
    await act(async () => {
        await sync();
    });
}

afterEach(() => vi.useRealTimers());

beforeEach(() => {
    scanLibrary.mockReset();
    notifyError.mockReset();
    getScanStatus.mockReset();
});

describe("a library scan that was refused", () => {
    it("says only an admin can scan when the reply was 403", async () => {
        scanLibrary.mockRejectedValue(refusal("Request failed", 403));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("only an admin can scan the library", { groupKey: "library-scan-start" });
    });

    it("does not blame permissions for a 500 whose message mentions admin or 403", async () => {
        scanLibrary.mockRejectedValue(refusal("admin job 403 crashed", 500));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan", { groupKey: "library-scan-start" });
    });

    it("says it could not start when there is no reply at all", async () => {
        scanLibrary.mockRejectedValue(new TypeError("Failed to fetch"));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan", { groupKey: "library-scan-start" });
    });

    it("still says it could not start when something other than an error was thrown", async () => {
        scanLibrary.mockRejectedValue(null);
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan", { groupKey: "library-scan-start" });
    });
});

describe("a library scan whose progress cannot be read", () => {
    const down = refusal("server error", 500);
    let state!: ReturnType<typeof useLibrarySync>;

    async function syncThroughOutage() {
        scanLibrary.mockResolvedValue({ jobId: "scan-1" });
        vi.useFakeTimers();
        getScanStatus.mockRejectedValue(down);
        function Probe() {
            state = useLibrarySync();
            return null;
        }
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        await act(async () =>
            dom.root.render(
                <QueryClientProvider client={client}>
                    <Probe />
                </QueryClientProvider>,
            ),
        );
        await act(async () => {
            await state.sync();
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(state.syncing).toBe(false);
    }

    const serverAnswers = async (reply: object) => {
        getScanStatus.mockReset();
        getScanStatus.mockResolvedValue(reply);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15_000);
        });
    };

    it("stops reporting syncing instead of spinning, and says nothing while the outcome is unknown", async () => {
        await syncThroughOutage();
        expect(notifyError).not.toHaveBeenCalled();
    });

    it("says nothing when the server comes back and the scan had finished", async () => {
        await syncThroughOutage();
        await serverAnswers({ status: "completed", progress: 100 });
        expect(state.syncing).toBe(false);
        expect(notifyError).not.toHaveBeenCalled();
    });

    it("keeps watching a scan the server resumed, and says nothing when it finishes", async () => {
        await syncThroughOutage();
        await serverAnswers({ status: "waiting", progress: 0 });
        expect(state.syncing).toBe(true);
        await serverAnswers({ status: "completed", progress: 100 });
        expect(state.syncing).toBe(false);
        expect(notifyError).not.toHaveBeenCalled();
    });

    it("leaves a queued scan's failure to the server, when it comes back and reports the scan failed", async () => {
        await syncThroughOutage();
        await serverAnswers({ status: "failed", progress: 0 });
        expect(notifyError).not.toHaveBeenCalled();
    });

    it("leaves a queued scan's failure to the server's tray row", async () => {
        scanLibrary.mockResolvedValue({ jobId: "scan-1", queued: true });
        getScanStatus.mockResolvedValue({ status: "failed", progress: 0 });
        await syncOnce();
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(notifyError).not.toHaveBeenCalled();
    });

    it("files the failure of a scan it joined under the server's key, once", async () => {
        scanLibrary.mockResolvedValue({ jobId: "scan-1", queued: false });
        getScanStatus.mockResolvedValue({ status: "failed", progress: 0 });
        await syncOnce();
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(notifyError).toHaveBeenCalledTimes(1);
        expect(notifyError).toHaveBeenCalledWith("library scan failed", { groupKey: "library-scan" });
    });

    it("says nothing when the scan completes", async () => {
        scanLibrary.mockResolvedValue({ jobId: "scan-1" });
        getScanStatus.mockResolvedValue({ status: "completed", progress: 100 });
        await syncOnce();
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(notifyError).not.toHaveBeenCalled();
    });
});
