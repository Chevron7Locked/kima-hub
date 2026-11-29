/** In Soulseek's grouped view, each user's header says whether that user's files are shown. */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("@/hooks/useQueries", () => ({ usePublicConfig: () => ({ canAcquire: true, locked: false }) }));

import { SoulseekBrowser } from "@/features/search/components/SoulseekBrowser";

const dom = mountHost();

const RESULT = {
    username: "peer",
    path: "Music\\Artist\\Album\\01 Song.flac",
    filename: "01 Song.flac",
    size: 30_000_000,
    bitrate: 1000,
    format: "flac",
};

const buttons = () => [...dom.host.querySelectorAll("button")];
const named = (name: string) => buttons().find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name)!;
const groupHeader = () => buttons().find((b) => b.textContent?.includes("peer"))!;

describe("Soulseek grouped view", () => {
    it("a user's header has aria-expanded that follows the toggle", () => {
        act(() =>
            dom.root.render(
                <SoulseekBrowser
                    results={[RESULT]}
                    isSearching={false}
                    isPolling={false}
                    uniqueUserCount={1}
                    downloadingFiles={new Set()}
                    onDownload={vi.fn()}
                    onBulkDownload={vi.fn()}
                />,
            ),
        );
        act(() => named("group by user").click());

        expect(groupHeader().textContent).toContain("1 file");
        // The first three users start open.
        expect(groupHeader().getAttribute("aria-expanded")).toBe("true");
        expect(document.getElementById(groupHeader().getAttribute("aria-controls")!)?.textContent).toContain("01 Song");

        act(() => groupHeader().click());
        expect(groupHeader().getAttribute("aria-expanded")).toBe("false");
        expect(groupHeader().hasAttribute("aria-controls")).toBe(false);
        expect(dom.host.textContent).not.toContain("01 Song");

        act(() => groupHeader().click());
        expect(groupHeader().getAttribute("aria-expanded")).toBe("true");
    });
});
