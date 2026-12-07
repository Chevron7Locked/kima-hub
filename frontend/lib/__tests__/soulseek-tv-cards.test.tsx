/** The remote's D-pad walks `[data-tv-section]` containers of `[data-tv-card]`s: Soulseek's downloads are cards. */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("@/hooks/useQueries", () => ({ usePublicConfig: () => ({ canAcquire: true, locked: false }) }));

import { SoulseekBrowser } from "@/features/search/components/SoulseekBrowser";

const dom = mountHost();

const result = (path: string, username = "peer") => ({
    username,
    path,
    filename: path,
    size: 30_000_000,
    bitrate: 1000,
    format: "flac",
});

function render() {
    act(() =>
        dom.root.render(
            <SoulseekBrowser
                results={[result("A\\01 One.flac"), result("A\\02 Two.flac")]}
                isSearching={false}
                isPolling={false}
                uniqueUserCount={1}
                downloadingFiles={new Set()}
                onDownload={vi.fn()}
                onBulkDownload={vi.fn()}
            />,
        ),
    );
}

function expectDownloadsAreCards() {
    const sections = dom.host.querySelectorAll("[data-tv-section]");
    expect(sections).toHaveLength(1);
    const cards = [...sections[0].querySelectorAll<HTMLElement>("[data-tv-card]")];
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["download from soulseek", "download from soulseek"]);
    expect(cards.map((c) => c.getAttribute("data-tv-card-index"))).toEqual(["0", "1"]);
}

describe("Soulseek results on a TV", () => {
    it("the flat list's download buttons are cards in one section", () => {
        render();
        expectDownloadsAreCards();
    });

    it("the grouped list's download buttons are cards in one section", () => {
        render();
        const group = [...dom.host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "group by user")!;
        act(() => group.click());
        expectDownloadsAreCards();
    });

    it("the grouped list numbers only the rows of open groups", () => {
        act(() =>
            dom.root.render(
                <SoulseekBrowser
                    results={[result("A\\01 One.flac", "ann"), result("A\\02 Two.flac", "ann"), result("B\\01 Three.flac", "bob"), result("C\\01 Four.flac", "cat")]}
                    isSearching={false}
                    isPolling={false}
                    uniqueUserCount={3}
                    downloadingFiles={new Set()}
                    onDownload={vi.fn()}
                    onBulkDownload={vi.fn()}
                />,
            ),
        );
        const buttons = () => [...dom.host.querySelectorAll("button")];
        act(() => buttons().find((b) => b.getAttribute("aria-label") === "group by user")!.click());
        act(() => buttons().find((b) => b.textContent?.includes("bob"))!.click());

        const indices = [...dom.host.querySelectorAll("[data-tv-card]")].map((c) => c.getAttribute("data-tv-card-index"));
        expect(indices).toEqual(["0", "1", "2"]);
    });

    it("a download already running is no card, since a disabled button cannot take focus", () => {
        act(() =>
            dom.root.render(
                <SoulseekBrowser
                    results={[result("A\\01 One.flac"), result("A\\02 Two.flac")]}
                    isSearching={false}
                    isPolling={false}
                    uniqueUserCount={1}
                    downloadingFiles={new Set(["peer:A\\01 One.flac"])}
                    onDownload={vi.fn()}
                    onBulkDownload={vi.fn()}
                />,
            ),
        );
        expect(dom.host.querySelectorAll("[data-tv-card]")).toHaveLength(1);
    });
});
