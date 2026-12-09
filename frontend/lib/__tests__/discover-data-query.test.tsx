// Discover's playlist and settings live in the query cache: a week that ends reads the playlist again, a like shows at
// once in the cache, a failed read says so until asked again, and the settings tab's save lands in the cache.
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { showDiscoverStatus } from "@/lib/discover-status";

const getCurrentDiscoverWeekly = vi.fn();
vi.mock("@/lib/api", () => ({
    api: {
        getDiscoverBatchStatus: vi.fn(async () => ({ active: false, status: null })),
        getCurrentDiscoverWeekly: () => getCurrentDiscoverWeekly(),
        getDiscoverConfig: vi.fn(async () => ({ playlistSize: 10 })),
    },
}));

import { useDiscoverData } from "@/features/discover/hooks/useDiscoverData";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let seen: ReturnType<typeof useDiscoverData> | null = null;

function Probe() {
    const data = useDiscoverData();
    useEffect(() => {
        seen = data;
    });
    return null;
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
const week = (...albumIds: string[]) => ({
    tracks: albumIds.map((albumId) => ({ id: `t-${albumId}`, albumId, isLiked: false, likedAt: null })),
    unavailable: [],
    totalCount: albumIds.length,
});

beforeEach(async () => {
    getCurrentDiscoverWeekly.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
});
afterEach(() => {
    act(() => root.unmount());
    host.remove();
    seen = null;
});
const open = async () => {
    await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
    await settle();
};

it("reads the playlist again when a running week ends", async () => {
    getCurrentDiscoverWeekly.mockResolvedValueOnce(week("a"));
    await open();
    await act(async () => showDiscoverStatus(client, { active: true, status: "downloading", batchId: "w1" }));
    await settle();

    getCurrentDiscoverWeekly.mockResolvedValueOnce(week("a", "b"));
    await act(async () => showDiscoverStatus(client, { active: false, status: null, batchId: "w1" }));
    await settle();
    expect(seen?.playlist?.tracks).toHaveLength(2);
});

it("shows a like in the cache straight away", async () => {
    getCurrentDiscoverWeekly.mockResolvedValueOnce(week("a", "b"));
    await open();
    await act(async () => seen?.updateTrackLiked("b", true));
    await settle();
    expect(seen?.playlist?.tracks.map((t) => t.isLiked)).toEqual([false, true]);
    await act(async () => seen?.updateTrackLiked("b", false));
    await settle();
    expect(seen?.playlist?.tracks.map((t) => t.isLiked)).toEqual([false, false]);
});

it("says a failed read failed, and a retry reads it again", async () => {
    getCurrentDiscoverWeekly.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(week("a"));
    await open();
    expect(seen?.loadError).toBe(true);
    expect(seen?.loading).toBe(false);

    await act(async () => { await seen?.reloadData(); });
    await settle();
    expect(seen?.loadError).toBe(false);
    expect(seen?.playlist?.tracks).toHaveLength(1);
});

it("holds the settings the tab saves", async () => {
    getCurrentDiscoverWeekly.mockResolvedValueOnce(week("a"));
    await open();
    await act(async () => seen?.setConfig({ playlistSize: 25 } as never));
    await settle();
    expect(seen?.config).toEqual({ playlistSize: 25 });
});
