/**
 * A Soulseek file whose start the server accepted stays started until the results are replaced: no timer re-arms it, so
 * it is not started twice and download-selected skips it. A start that fails, or fetches nothing, can be tried again.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

const { downloadFromSoulseek, searchSoulseek, getSlskdStatus } = vi.hoisted(() => ({
    downloadFromSoulseek: vi.fn(),
    searchSoulseek: vi.fn(),
    getSlskdStatus: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ api: { downloadFromSoulseek, searchSoulseek, getSlskdStatus } }));
vi.mock("@/lib/notify", () => ({ notify: { info: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/useActivityPanel", () => ({ openActivityPanel: vi.fn() }));

import { useSoulseekSearch } from "@/features/search/hooks/useSoulseekSearch";
import type { SoulseekResult } from "@/features/search/types";

const dom = mountHost();
const file = (name: string) =>
    ({ username: "peer", path: `A\\${name}`, filename: name, size: 10 }) as unknown as SoulseekResult;
const ONE = file("01 One.flac");
const TWO = file("02 Two.flac");
const KEY = `peer:${ONE.path}`;
const hook: { current?: ReturnType<typeof useSoulseekSearch> } = {};

function Probe({ query }: { query: string }) {
    const search = useSoulseekSearch({ query });
    useEffect(() => {
        hook.current = search;
    });
    return null;
}

const mount = (query = "") =>
    act(async () => {
        dom.root.render(
            <QueryClientProvider client={new QueryClient()}>
                <Probe query={query} />
            </QueryClientProvider>,
        );
    });
const download = (...files: SoulseekResult[]) =>
    act(async () => {
        for (const f of files) await hook.current!.handleDownload(f);
    });
const started = () => [...hook.current!.startedFiles];

afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
});

describe("a Soulseek file the server started", () => {
    it("is still started long after the old five seconds, and a second press starts nothing", async () => {
        vi.useFakeTimers();
        getSlskdStatus.mockResolvedValue({ enabled: false });
        downloadFromSoulseek.mockResolvedValue({ success: true, jobId: "j1" });
        await mount();
        await download(ONE);

        await act(async () => void vi.advanceTimersByTime(60_000));
        expect(started()).toEqual([KEY]);

        await download(ONE);
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(1);
    });

    it("is not started twice when two presses land before the server answers", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        let answer!: (reply: unknown) => void;
        downloadFromSoulseek.mockReturnValue(new Promise((resolve) => (answer = resolve)));
        await mount();
        await act(async () => {
            const first = hook.current!.handleDownload(ONE);
            const second = hook.current!.handleDownload(ONE);
            answer({ success: true });
            await Promise.all([first, second]);
        });
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(1);
    });

    it("download-selected skips the rows already started", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        downloadFromSoulseek.mockResolvedValue({ success: true });
        await mount();
        await download(ONE);
        await act(async () => hook.current!.handleBulkDownload([ONE, TWO]));
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(2);
        expect(downloadFromSoulseek.mock.calls.map((c) => c[1])).toEqual([ONE.path, TWO.path]);
        expect(started()).toEqual([KEY, `peer:${TWO.path}`]);
    });
});

describe("a Soulseek start that did not take", () => {
    it("can be tried again after a failure", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        downloadFromSoulseek.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ success: true });
        await mount();
        await download(ONE);
        expect(started()).toEqual([]);
        await download(ONE);
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(2);
        expect(started()).toEqual([KEY]);
    });

    it("can be tried again when the server fetched nothing", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        downloadFromSoulseek.mockResolvedValue({ success: true, alreadyQueued: true });
        await mount();
        await download(ONE);
        expect(started()).toEqual([]);
    });
});

describe("a new search", () => {
    it("starts with nothing marked started, so a failed file seen again can be retried", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: true });
        searchSoulseek.mockResolvedValue({ searchId: "s" });
        downloadFromSoulseek.mockResolvedValue({ success: true });
        await mount("low");
        await download(ONE);
        expect(started()).toEqual([KEY]);
        await mount("things");
        expect(started()).toEqual([]);
        await download(ONE);
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(2);
    });

    it("is not undone by an older search's start that fails after it", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: true });
        searchSoulseek.mockResolvedValue({ searchId: "s" });
        let fail!: (error: Error) => void;
        downloadFromSoulseek
            .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
            .mockResolvedValue({ success: true });
        await mount("low");
        let old!: Promise<void>;
        await act(async () => void (old = hook.current!.handleDownload(ONE)));
        await mount("things");
        await download(ONE);
        expect(started()).toEqual([KEY]);

        await act(async () => {
            fail(new Error("late"));
            await old;
        });
        expect(started()).toEqual([KEY]);
    });
});
