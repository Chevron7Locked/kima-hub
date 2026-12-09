// A scan whose job the server no longer knows (404) has ended: the status reads completed and polling stops. A server
// that stops answering leaves the scan unreachable, not failed: the hook keeps asking and reports what the server says.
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
    const render = (id = jobId) =>
        act(async () =>
            dom.root.render(
                <QueryClientProvider client={client}>
                    <Probe jobId={id} />
                </QueryClientProvider>,
            ),
        );
    await render();
    return { client, render };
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

    it("reads unreachable, not failed, when reading the status keeps failing, and keeps asking slowly", async () => {
        getScanStatus.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
        expect(dom.host.textContent).toBe("unreachable");
        expect(getScanStatus).toHaveBeenCalledTimes(6);
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(getScanStatus).toHaveBeenCalledTimes(12);
    });

    it("keeps reading unreachable while a later read hangs, instead of blanking back to scanning", async () => {
        getScanStatus.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
        getScanStatus.mockReturnValue(new Promise(() => {}));
        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(dom.host.textContent).toBe("unreachable");
    });

    it("reads the job as the server says once it answers again, however the scan ended meanwhile", async () => {
        const down = Object.assign(new Error("server error"), { status: 500 });
        getScanStatus.mockRejectedValue(down);
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
        expect(dom.host.textContent).toBe("unreachable");

        getScanStatus.mockResolvedValue({ status: "completed", progress: 100 });
        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(dom.host.textContent).toBe("completed");
        const calls = getScanStatus.mock.calls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        expect(getScanStatus).toHaveBeenCalledTimes(calls);
    });

    it("reads unreachable when the read breaks after the scan was seen running, then running again once it answers", async () => {
        getScanStatus
            .mockResolvedValueOnce({ status: "active", progress: 10 })
            .mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        await mount("scan-1");
        await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
        expect(dom.host.textContent).toBe("unreachable");
        getScanStatus.mockResolvedValue({ status: "waiting", progress: 0 });
        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(dom.host.textContent).toBe("waiting");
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

    it("counts failed reads afresh once a new sync clears the job, so its first failed read is not unreachable", async () => {
        getScanStatus.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        const { client, render } = await mount("scan-full");
        await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
        expect(dom.host.textContent).toBe("unreachable");

        await act(async () => { client.removeQueries({ queryKey: ["scan-status", "scan-full"] }); });
        await render();
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        expect(dom.host.textContent).toBe("none");
    });

    it("does not count a read begun before the new sync cleared the job as that sync's failure", async () => {
        const down = Object.assign(new Error("server error"), { status: 500 });
        let failLate: (e: Error) => void = () => {};
        getScanStatus.mockReturnValueOnce(new Promise((_, reject) => { failLate = reject; }));
        getScanStatus.mockRejectedValue(down);
        const { client, render } = await mount("scan-full");
        await act(async () => { client.removeQueries({ queryKey: ["scan-status", "scan-full"] }); });
        await act(async () => { failLate(down); });
        await render();
        // Five failed reads of the new sync: one short of unreachable, unless the late failure was counted too.
        await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
        expect(getScanStatus).toHaveBeenCalledTimes(6);
        expect(dom.host.textContent).toBe("none");
    });

    it("does not count a read of the previous job that fails after the job id changed", async () => {
        const down = Object.assign(new Error("server error"), { status: 500 });
        let failLate: (e: Error) => void = () => {};
        getScanStatus.mockReturnValueOnce(new Promise((_, reject) => { failLate = reject; }));
        getScanStatus.mockRejectedValue(down);
        const { render } = await mount("scan-a");
        await render("scan-b");
        await act(async () => { failLate(down); });
        await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
        expect(getScanStatus).toHaveBeenCalledTimes(6);
        expect(dom.host.textContent).toBe("none");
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
