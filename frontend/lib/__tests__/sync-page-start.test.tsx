/**
 * The first-scan page starts the scan when it loads. A server that is not answering yet is not a failure: the page says
 * so, tries again every 10 s and carries on once it answers. A refusal the server gives again (403) is a failure.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

const { scanLibrary, getScanStatus, push } = vi.hoisted(() => ({ scanLibrary: vi.fn(), getScanStatus: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/api", () => ({ api: { scanLibrary, getScanStatus } }));

import SyncPage from "@/app/sync/page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    vi.useFakeTimers();
    scanLibrary.mockReset();
    getScanStatus.mockReset();
    getScanStatus.mockResolvedValue({ status: "active", progress: 20 });
    push.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

async function mount() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><SyncPage /></QueryClientProvider>));
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const down = (status?: number) => Object.assign(new Error("down"), { status });

it("says the server is not answering, not that the sync failed, and starts the scan when it answers", async () => {
    scanLibrary.mockRejectedValue(down());
    await mount();
    await pass(25_000);

    expect(container.querySelector("h2")?.textContent).toBe("Lost Touch With The Server");
    expect(container.textContent).not.toMatch(/failed to start|didn't finish/i);
    expect(scanLibrary.mock.calls.length).toBeGreaterThanOrEqual(3);

    scanLibrary.mockReset();
    scanLibrary.mockResolvedValue({ jobId: "scan-1", queued: true });
    await pass(11_000);
    expect(container.querySelector("h2")?.textContent).toBe("Setting Things Up");
    expect(getScanStatus).toHaveBeenCalled();
    const calls = scanLibrary.mock.calls.length;
    await pass(30_000);
    expect(scanLibrary).toHaveBeenCalledTimes(calls);
});

it("retries a 5xx answer the same way", async () => {
    scanLibrary.mockRejectedValueOnce(down(503)).mockResolvedValue({ jobId: "scan-1", queued: true });
    await mount();
    await pass(11_000);
    expect(scanLibrary).toHaveBeenCalledTimes(2);
    expect(container.querySelector("h2")?.textContent).toBe("Setting Things Up");
});

it("reports a refusal it would get again, and does not retry it", async () => {
    scanLibrary.mockRejectedValue(down(403));
    await mount();
    await pass(30_000);
    expect(container.querySelector("h2")?.textContent).toBe("Sync Didn't Finish");
    expect(scanLibrary).toHaveBeenCalledTimes(1);
});

it("stops trying when the page is left", async () => {
    scanLibrary.mockRejectedValue(down());
    await mount();
    act(() => root.render(<div />));
    await pass(60_000);
    expect(scanLibrary).toHaveBeenCalledTimes(1);
});
