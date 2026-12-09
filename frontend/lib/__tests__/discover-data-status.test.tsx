/**
 * The Discover page's own status fetch (on mount and every 30 s while a week runs) is held to the same rule as live
 * events: a status read before its week ended, landing after the end was heard, leaves the week ended. A generation
 * the server says is under way shows as generating, and is read again until it is not.
 */
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { showDiscoverStatus } from "@/lib/discover-status";

const getDiscoverBatchStatus = vi.fn();
vi.mock("@/lib/api", () => ({
    api: {
        getDiscoverBatchStatus: () => getDiscoverBatchStatus(),
        getCurrentDiscoverWeekly: vi.fn(async () => ({ tracks: [], totalCount: 0 })),
        getDiscoverConfig: vi.fn(async () => ({ playlistSize: 10 })),
    },
}));

import { useDiscoverData } from "@/features/discover/hooks/useDiscoverData";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let seen: ReturnType<typeof useDiscoverData> | null = null;

function Probe() {
    const data = useDiscoverData();
    useEffect(() => {
        seen = data;
    });
    return null;
}

beforeEach(() => {
    getDiscoverBatchStatus.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
});
afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    seen = null;
});

// The requests resolve and the cache tells its readers on a timer of its own.
const flush = () =>
    act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
    });

it("a generation that fails before it makes its week stops showing as generating", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const noWeek = { active: false, status: null, progress: null, lastBatchId: null, lastBatchStatus: null };
    getDiscoverBatchStatus.mockResolvedValueOnce({ ...noWeek, generating: true }).mockResolvedValue({ ...noWeek, generating: false });

    await act(async () => {
        root.render(
            <QueryClientProvider client={client}>
                <Probe />
            </QueryClientProvider>,
        );
    });
    await flush();
    expect(seen?.isGenerating).toBe(true);

    // No event comes for a generation that never made a week: the page asks again.
    await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
    });
    // The cache tells its readers on a timer of its own.
    await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
    });

    expect(seen?.isGenerating).toBe(false);
});

it("a fetched status read before its week ended leaves the week ended", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The stream heard the week end, as `useEventSource` writes it.
    const endedWeek = { active: false, status: null, batchId: "week-a" };
    showDiscoverStatus(client, endedWeek);
    getDiscoverBatchStatus.mockResolvedValue({
        active: true, status: "scanning", batchId: "week-a", progress: 100, completed: 4, failed: 0, total: 4,
    });

    await act(async () => {
        root.render(
            <QueryClientProvider client={client}>
                <Probe />
            </QueryClientProvider>,
        );
    });
    await flush();

    expect(getDiscoverBatchStatus).toHaveBeenCalled();
    expect(seen?.batchStatus).toEqual(endedWeek);
});
