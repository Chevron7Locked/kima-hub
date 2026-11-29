/**
 * Soulseek's format and view buttons are toggles: each says whether it is on through `aria-pressed`, not colour alone,
 * and none submits a form. "all" clears the other formats, and clearing the last one turns "all" back on.
 */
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

function render() {
    act(() =>
        dom.root.render(
            <SoulseekBrowser
                results={[RESULT]}
                isSearching={false}
                isPolling={false}
                uniqueUserCount={0}
                downloadingFiles={new Set()}
                onDownload={vi.fn()}
                onBulkDownload={vi.fn()}
            />,
        ),
    );
}

function buttonNamed(name: string): HTMLButtonElement {
    const found = [...dom.host.querySelectorAll("button")].find(
        (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name,
    );
    if (!found) throw new Error(`no button named ${name}`);
    return found;
}

const press = (name: string) => act(() => buttonNamed(name).click());

const pressed = (...names: string[]) => names.map((n) => buttonNamed(n).getAttribute("aria-pressed"));

const FORMATS = ["All", "FLAC", "320+", "256+"];

describe("Soulseek toggles", () => {
    it("are type=button, and the icon buttons have names", () => {
        render();
        for (const name of [...FORMATS, "flat list", "group by user"]) {
            expect(buttonNamed(name).getAttribute("type")).toBe("button");
        }
        expect(buttonNamed("flat list").title).toBe("flat list");
        expect(buttonNamed("group by user").title).toBe("group by user");
    });

    it("format buttons follow each toggle, and all clears the others", () => {
        render();
        expect(pressed(...FORMATS)).toEqual(["true", "false", "false", "false"]);

        press("FLAC");
        expect(pressed(...FORMATS)).toEqual(["false", "true", "false", "false"]);

        press("320+");
        expect(pressed(...FORMATS)).toEqual(["false", "true", "true", "false"]);

        press("All");
        expect(pressed(...FORMATS)).toEqual(["true", "false", "false", "false"]);

        press("256+");
        press("256+");
        expect(pressed(...FORMATS)).toEqual(["true", "false", "false", "false"]);
    });

    it("the view pair says which view is on", () => {
        render();
        expect(pressed("flat list", "group by user")).toEqual(["true", "false"]);

        press("group by user");
        expect(pressed("flat list", "group by user")).toEqual(["false", "true"]);

        press("flat list");
        expect(pressed("flat list", "group by user")).toEqual(["true", "false"]);
    });
});
