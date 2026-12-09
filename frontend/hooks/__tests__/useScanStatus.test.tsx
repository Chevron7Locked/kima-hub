// A scan whose job the server no longer knows (404) has ended: the status reads completed and polling stops.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const { getScanStatus } = vi.hoisted(() => ({ getScanStatus: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { getScanStatus } }));

import { useScanStatus } from "../useScanStatus";

const dom = mountHost();
function Probe({ jobId }: { jobId: string | null }) {
    return <p>{useScanStatus(jobId).data?.status ?? "none"}</p>;
}

async function mount(jobId: string | null) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
        dom.root.render(
            <QueryClientProvider client={client}>
                <Probe jobId={jobId} />
            </QueryClientProvider>,
        ),
    );
}

beforeEach(() => {
    vi.useFakeTimers();
    getScanStatus.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("the scan status of a job", () => {
    it("reads completed and stops polling when the server answers 404", async () => {
        getScanStatus.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(dom.host.textContent).toBe("completed");
        expect(getScanStatus).toHaveBeenCalledTimes(1);
    });

    it("reads failed and stops polling when reading the status keeps failing", async () => {
        getScanStatus.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(dom.host.textContent).toBe("failed");
        expect(getScanStatus).toHaveBeenCalledTimes(6);
    });

    it("reads failed when the read breaks after the scan was seen running", async () => {
        getScanStatus
            .mockResolvedValueOnce({ status: "active", progress: 10 })
            .mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(dom.host.textContent).toBe("failed");
        expect(getScanStatus).toHaveBeenCalledTimes(7);
    });

    it("keeps reading through a few failed reads and reads the scan as it is once one succeeds", async () => {
        getScanStatus
            .mockRejectedValueOnce(Object.assign(new Error("server error"), { status: 500 }))
            .mockRejectedValueOnce(Object.assign(new Error("server error"), { status: 500 }))
            .mockResolvedValueOnce({ status: "active", progress: 40 })
            .mockResolvedValue({ status: "completed", progress: 100 });
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(dom.host.textContent).toBe("active");
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(dom.host.textContent).toBe("completed");
    });

    it("keeps polling while the scan is active, then stops once it completes", async () => {
        getScanStatus
            .mockResolvedValueOnce({ status: "active", progress: 10 })
            .mockResolvedValue({ status: "completed", progress: 100 });
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(dom.host.textContent).toBe("active");
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(dom.host.textContent).toBe("completed");
        expect(getScanStatus).toHaveBeenCalledTimes(2);
    });

    it("asks nothing without a job id", async () => {
        await mount(null);
        expect(getScanStatus).not.toHaveBeenCalled();
    });
});
