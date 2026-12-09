/** Soulseek results: the store appends in place, and the browser's paging holds while a search streams in. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("@/hooks/useQueries", () => ({ usePublicConfig: () => ({ canAcquire: true, locked: false }) }));

import { SoulseekBrowser } from "@/features/search/components/SoulseekBrowser";
import { searchResultStore } from "@/lib/search-result-store";
import type { SoulseekResult } from "@/features/search/types";

const dom = mountHost();

const file = (n: number): SoulseekResult =>
    ({
        username: `peer${n % 7}`,
        path: `Music\\Album\\${n}.flac`,
        filename: `${n}.flac`,
        size: 1_000 + n,
        bitrate: 1000,
        format: "flac",
    }) as SoulseekResult;
const files = (count: number) => Array.from({ length: count }, (_, i) => file(i));

let seen: () => void;
beforeEach(() => {
    class FakeObserver {
        constructor(cb: IntersectionObserverCallback) {
            seen = () => cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        observe() {}
        disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", FakeObserver);
});
afterEach(() => vi.unstubAllGlobals());

const render = (results: SoulseekResult[]) =>
    act(() =>
        dom.root.render(
            <SoulseekBrowser
                results={results}
                isSearching={false}
                isPolling
                uniqueUserCount={7}
                startedFiles={new Set()}
                onDownload={vi.fn()}
                onBulkDownload={vi.fn()}
            />,
        ),
    );
const shown = () => dom.host.textContent?.match(/Showing (\d+) of (\d+) results/)?.slice(1).map(Number);

describe("search result store", () => {
    it("appends a batch to the session's own array, in order", () => {
        searchResultStore.push("s1", files(2));
        const before = searchResultStore.getSession("s1")!.results;

        searchResultStore.push("s1", [file(2), file(3)]);

        const after = searchResultStore.getSession("s1")!.results;
        expect(after).toBe(before);
        expect(after.map((r) => r.filename)).toEqual(["0.flac", "1.flac", "2.flac", "3.flac"]);
        searchResultStore.clear("s1");
    });
});

describe("search result store, late batches", () => {
    it("starts a session at a search's first batch, whenever it arrives", () => {
        searchResultStore.push("s2", files(1));
        expect(searchResultStore.getSession("s2")?.results).toHaveLength(1);
        searchResultStore.clear("s2");
    });

    it("drops a batch that arrives after its search was cleared, and tells nobody", () => {
        const listener = vi.fn();
        searchResultStore.push("s3", files(1));
        searchResultStore.subscribe("s3", listener);
        searchResultStore.clear("s3");

        searchResultStore.push("s3", files(2));
        searchResultStore.complete("s3");

        expect(searchResultStore.getSession("s3")).toBeUndefined();
        expect(listener).not.toHaveBeenCalled();
    });

    it("forgets an old cleared search once many newer ones have been cleared", () => {
        searchResultStore.clear("first");
        for (let i = 0; i < 100; i++) searchResultStore.clear(`later-${i}`);

        searchResultStore.push("first", files(1));

        expect(searchResultStore.getSession("first")).toBeDefined();
        searchResultStore.clear("first");
    });
});

describe("Soulseek result paging", () => {
    it("keeps the pages already shown when another batch arrives", () => {
        render(files(250));
        expect(shown()).toEqual([100, 250]);
        act(() => seen());
        expect(shown()).toEqual([200, 250]);

        render(files(300));

        expect(shown()).toEqual([200, 300]);
    });

    it("starts over when the sort or the filter changes", () => {
        render(files(250));
        act(() => seen());
        expect(shown()).toEqual([200, 250]);

        const sort = dom.host.querySelector("select")!;
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(sort, "size");
            sort.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(shown()).toEqual([100, 250]);

        act(() => seen());
        const flac = [...dom.host.querySelectorAll("button")].find((b) => b.textContent === "FLAC")!;
        act(() => flac.click());
        expect(shown()).toEqual([100, 250]);
    });

    it("keeps the pages shown when \"all\" is pressed while it is already on", () => {
        render(files(250));
        act(() => seen());

        const all = [...dom.host.querySelectorAll("button")].find((b) => b.textContent === "All")!;
        act(() => all.click());

        expect(shown()).toEqual([200, 250]);
    });

    it("starts over when a new search replaces the results", () => {
        render(files(250));
        act(() => seen());
        expect(shown()).toEqual([200, 250]);

        render([]);
        render(files(150));

        expect(shown()).toEqual([100, 150]);
    });
});
