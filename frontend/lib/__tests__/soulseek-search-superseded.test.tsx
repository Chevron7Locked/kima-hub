/** A Soulseek search replaced before its POST answers leaves nothing in the result store. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

const { searchSoulseek } = vi.hoisted(() => ({ searchSoulseek: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { searchSoulseek, getSlskdStatus: vi.fn().mockResolvedValue({ enabled: true }) } }));
vi.mock("@/lib/notify", () => ({ notify: { info: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/useActivityPanel", () => ({ openActivityPanel: vi.fn() }));

import { useSoulseekSearch } from "@/features/search/hooks/useSoulseekSearch";
import { searchResultStore } from "@/lib/search-result-store";
import type { SoulseekResult } from "@/features/search/types";

const dom = mountHost();
const result = { username: "peer", path: "a\\1.flac", filename: "1.flac", size: 1 } as unknown as SoulseekResult;
const hookRef: { current?: ReturnType<typeof useSoulseekSearch> } = {};

function Probe({ query }: { query: string }) {
    const search = useSoulseekSearch({ query });
    useEffect(() => {
        hookRef.current = search;
    });
    return null;
}

const render = (query: string) =>
    act(async () => {
        dom.root.render(
            <QueryClientProvider client={new QueryClient()}>
                <Probe query={query} />
            </QueryClientProvider>,
        );
    });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
});

describe("a search replaced while its POST is out", () => {
    it("keeps a late batch for it out of the store", async () => {
        let answer!: (reply: { searchId: string }) => void;
        searchSoulseek.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
        await render("first");
        await act(async () => {
            await vi.advanceTimersByTimeAsync(800);
        });
        expect(searchSoulseek).toHaveBeenCalledTimes(1);

        await render("second");
        await act(async () => {
            answer({ searchId: "stale" });
        });
        searchResultStore.push("stale", [result]);

        expect(searchResultStore.getSession("stale")).toBeUndefined();
    });
});
