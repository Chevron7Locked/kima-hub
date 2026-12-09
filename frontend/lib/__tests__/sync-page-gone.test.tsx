/**
 * The first-scan page treats a scan job the server no longer knows (404) as ended: it says it is done and stops asking.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

const gone = () => Promise.reject(Object.assign(new Error("not found"), { status: 404 }));
const { getScanStatus, push } = vi.hoisted(() => ({ getScanStatus: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/api", () => ({ api: { scanLibrary: vi.fn(async () => ({ jobId: "scan-1" })), getScanStatus } }));

import SyncPage from "@/app/sync/page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    getScanStatus.mockReset();
    getScanStatus.mockImplementation(gone);
    push.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

it("a scan job that is gone reads as done and is asked about once", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><SyncPage /></QueryClientProvider>));
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)); });

    expect(container.textContent).toContain("All set!");
    expect(getScanStatus).toHaveBeenCalledTimes(1);
});

it("a scan whose status cannot be read says the outcome is unknown, keeps asking, and finishes when the server answers", async () => {
    vi.useFakeTimers();
    try {
        getScanStatus.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        await act(async () => root.render(<QueryClientProvider client={client}><SyncPage /></QueryClientProvider>));
        await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });

        expect(container.querySelector("h2")?.textContent).toBe("Lost Touch With The Server");
        expect(container.textContent).not.toMatch(/didn't finish|scan failed/i);
        expect(getScanStatus.mock.calls.length).toBeGreaterThan(6);

        getScanStatus.mockReset();
        getScanStatus.mockResolvedValue({ status: "completed", progress: 100 });
        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(container.textContent).toContain("All set!");
        expect(push).toHaveBeenCalledTimes(1);
    } finally {
        vi.useRealTimers();
    }
});

async function mountUntilDone() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><SyncPage /></QueryClientProvider>));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(container.textContent).toContain("All set!");
}

it("skipping while the redirect is pending goes home once", async () => {
    await mountUntilDone();
    const skip = [...container.querySelectorAll("button")].find((b) => /skip/i.test(b.textContent ?? ""))!;
    await act(async () => skip.click());
    await act(async () => { await new Promise((r) => setTimeout(r, 1700)); });

    expect(push).toHaveBeenCalledTimes(1);
});

it("leaving the page while the redirect is pending does not route home afterwards", async () => {
    await mountUntilDone();
    act(() => root.render(<div />));
    await act(async () => { await new Promise((r) => setTimeout(r, 1700)); });

    expect(push).not.toHaveBeenCalled();
});
