// The stats page's figures: the last ones loaded stay on screen while another period loads or fails, and a failed first
// load is asked again on "try again".
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
vi.mock("@/lib/api", () => ({ api: { get: (path: string) => get(path) } }));

import { useStatsFigures } from "@/features/stats/useStatsFigures";
import type { Period } from "@/features/stats/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let seen: ReturnType<typeof useStatsFigures> | null = null;
let client: QueryClient;

function Probe({ period }: { period: Period }) {
    const figures = useStatsFigures(period, true);
    useEffect(() => {
        seen = figures;
    });
    return null;
}
const show = (period: Period) =>
    act(async () => {
        root.render(<QueryClientProvider client={client}><Probe period={period} /></QueryClientProvider>);
    });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
const figures = (period: Period) => ({ period, listening: { plays: 3 } });

beforeEach(() => {
    get.mockReset();
    client = new QueryClient();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
});
afterEach(() => {
    act(() => root.unmount());
    host.remove();
    seen = null;
});

it("keeps the old period's figures on screen, marked as reloading, while the next period loads", async () => {
    get.mockResolvedValueOnce(figures("all"));
    await show("all");
    await settle();
    expect(seen?.data).toMatchObject({ period: "all" });

    let answer: (value: unknown) => void = () => {};
    get.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await show("30d");
    expect(get).toHaveBeenLastCalledWith(expect.stringContaining("period=30d"));
    expect(seen?.data).toMatchObject({ period: "all" });
    expect(seen?.reloading).toBe(true);

    await act(async () => answer(figures("30d")));
    await settle();
    expect(seen?.data).toMatchObject({ period: "30d" });
    expect(seen?.reloading).toBe(false);
});

it("keeps the figures on screen when the next period fails, and says so", async () => {
    get.mockResolvedValueOnce(figures("all"));
    await show("all");
    await settle();

    get.mockRejectedValueOnce(new Error("down"));
    await show("12mo");
    await settle();
    expect(seen?.failed).toBe(true);
    expect(seen?.data).toMatchObject({ period: "all" });
});

it("asks again from 'try again' after a failed first load", async () => {
    get.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(figures("all"));
    await show("all");
    await settle();
    expect(seen?.failed).toBe(true);
    expect(seen?.data).toBeNull();

    await act(async () => seen?.retry());
    await settle();
    expect(seen?.failed).toBe(false);
    expect(seen?.data).toMatchObject({ period: "all" });
    expect(get).toHaveBeenCalledTimes(2);
});
