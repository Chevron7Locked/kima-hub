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
import { notify } from "@/lib/notify";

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

const LINE_FULL = "too many downloads waiting; try again when some finish";
const full = () => Object.assign(new Error(LINE_FULL), { status: 429, data: { error: LINE_FULL } });
const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"].map((n) => file(`${n}.flac`));
const keyOf = (f: SoulseekResult) => `peer:${f.path}`;

describe("a bulk download that meets a full Soulseek line", () => {
    const run = async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        await mount();
        await act(async () => hook.current!.handleBulkDownload(FILES));
    };

    it("starts nothing more after the first full reply and files one grouped notice with the count", async () => {
        downloadFromSoulseek.mockResolvedValueOnce({ success: true }).mockRejectedValue(full());
        await run();

        expect(downloadFromSoulseek.mock.calls.length).toBeLessThan(FILES.length);
        expect(notify.error).toHaveBeenCalledTimes(1);
        const [title, options] = vi.mocked(notify.error).mock.calls[0];
        expect(title).toBe("soulseek line is full");
        expect(options?.groupKey).toBe("soulseek-line-full");
        expect(options?.message).toBe(
            `${FILES.length - 1} files were not started; try again when some downloads finish`,
        );
        expect(title + options?.message).toBe((title + options?.message)?.toLowerCase());
    });

    it("leaves the files it did not start unmarked, and keeps the started one", async () => {
        downloadFromSoulseek.mockResolvedValueOnce({ success: true }).mockRejectedValue(full());
        await run();
        expect(started()).toEqual([keyOf(FILES[0])]);

        downloadFromSoulseek.mockReset().mockResolvedValue({ success: true });
        await act(async () => hook.current!.handleBulkDownload(FILES));
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(FILES.length - 1);
        expect(started()).toHaveLength(FILES.length);
    });

    it("counts a file as not started once, whether it got the full reply or was never sent", async () => {
        downloadFromSoulseek.mockRejectedValue(full());
        await run();
        expect(vi.mocked(notify.error).mock.calls[0][1]?.message).toBe(
            `${FILES.length} files were not started; try again when some downloads finish`,
        );
        expect(started()).toEqual([]);
    });

    it("does not count an unsent file that was already started", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        downloadFromSoulseek.mockResolvedValueOnce({ success: true }).mockRejectedValue(full());
        await mount();
        await download(FILES[7]);
        await act(async () => hook.current!.handleBulkDownload(FILES));
        expect(vi.mocked(notify.error).mock.calls[0][1]?.message).toBe(
            `${FILES.length - 1} files were not started; try again when some downloads finish`,
        );
    });

    it("says file, not files, for one", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        downloadFromSoulseek.mockRejectedValue(full());
        await mount();
        await act(async () => hook.current!.handleBulkDownload([ONE]));
        expect(vi.mocked(notify.error).mock.calls[0][1]?.message).toBe(
            "1 file was not started; try again when some downloads finish",
        );
    });

    it("keeps the per-file notice for other failures and goes on", async () => {
        downloadFromSoulseek.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ success: true });
        await run();
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(FILES.length);
        expect(notify.error).toHaveBeenCalledTimes(1);
        expect(vi.mocked(notify.error).mock.calls[0][0]).toBe("failed to start download");
        expect(started()).toHaveLength(FILES.length - 1);
    });

    it("files no line-full notice for a single press, which keeps its failure notice", async () => {
        getSlskdStatus.mockResolvedValue({ enabled: false });
        downloadFromSoulseek.mockRejectedValue(full());
        await mount();
        await download(ONE);
        expect(vi.mocked(notify.error).mock.calls.map((c) => c[0])).toEqual(["failed to start download"]);
        expect(started()).toEqual([]);
    });

    it("does not take any other 429 for a full line", async () => {
        const slowDown = Object.assign(new Error("slow down"), { status: 429, data: { error: "slow down" } });
        downloadFromSoulseek.mockRejectedValueOnce(slowDown).mockResolvedValue({ success: true });
        await run();
        expect(downloadFromSoulseek).toHaveBeenCalledTimes(FILES.length);
        expect(vi.mocked(notify.error).mock.calls.map((c) => c[0])).toEqual(["failed to start download"]);
    });
});
