// A scan that failed or cannot be read stops the sync button and tells the tray. A refused scan says "only an admin"
// from the reply's status (403), never from words in the message.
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
        expect(notifyError).toHaveBeenCalledWith("only an admin can scan the library");
    });

    it("does not blame permissions for a 500 whose message mentions admin or 403", async () => {
        scanLibrary.mockRejectedValue(refusal("admin job 403 crashed", 500));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan");
    });

    it("says it could not start when there is no reply at all", async () => {
        scanLibrary.mockRejectedValue(new TypeError("Failed to fetch"));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan");
    });

    it("still says it could not start when something other than an error was thrown", async () => {
        scanLibrary.mockRejectedValue(null);
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan");
    });
});

describe("a library scan whose progress cannot be read", () => {
    it("stops reporting syncing instead of spinning on a server that is not answering", async () => {
        scanLibrary.mockResolvedValue({ jobId: "scan-1" });
        vi.useFakeTimers();
        getScanStatus.mockRejectedValue(refusal("server error", 500));
        let state!: ReturnType<typeof useLibrarySync>;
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
            await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getScanStatus).toHaveBeenCalledTimes(6);
        expect(state.syncing).toBe(false);
        expect(notifyError).toHaveBeenCalledTimes(1);
        expect(notifyError).toHaveBeenCalledWith("the library scan didn't finish", expect.objectContaining({ groupKey: "library-scan-failed" }));
    });

    it("tells the tray once when the server reports the scan failed", async () => {
        scanLibrary.mockResolvedValue({ jobId: "scan-1" });
        getScanStatus.mockResolvedValue({ status: "failed", progress: 0 });
        await syncOnce();
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(notifyError).toHaveBeenCalledTimes(1);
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
