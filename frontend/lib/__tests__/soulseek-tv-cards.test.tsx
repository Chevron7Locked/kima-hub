/** The remote's D-pad walks `[data-tv-section]` rows of `[data-tv-card]`s: the Soulseek page's controls and results. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { mountHost } from "./helpers/dom";

const config = vi.hoisted(() => ({ canAcquire: true, locked: false }));
const tv = vi.hoisted(() => ({ on: true }));
vi.mock("@/hooks/useQueries", () => ({ usePublicConfig: () => config }));
vi.mock("@/lib/tv-utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/tv-utils")>()),
    useIsTV: () => tv.on,
}));

import { SoulseekBrowser } from "@/features/search/components/SoulseekBrowser";
import { useTVNavigation } from "@/hooks/useTVNavigation";

const dom = mountHost();
const probe = {} as { key: (key: string) => void };

beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
    config.canAcquire = true;
    config.locked = false;
    tv.on = true;
});

const result = (path: string, username = "peer", extra: Record<string, unknown> = {}) => ({
    username,
    path,
    filename: path,
    size: 30_000_000,
    bitrate: 1000,
    format: "flac",
    ...extra,
});

const TWO = [result("A\\01 One.flac"), result("A\\02 Two.flac")];

type Props = Partial<React.ComponentProps<typeof SoulseekBrowser>>;

function Page(props: Props) {
    const { containerRef, handleKeyDown } = useTVNavigation();
    useEffect(() => {
        probe.key = (key) => handleKeyDown(new KeyboardEvent("keydown", { key, cancelable: true }));
    });
    return (
        <main ref={containerRef as React.RefObject<HTMLElement>}>
            <SoulseekBrowser
                results={TWO}
                isSearching={false}
                isPolling={false}
                uniqueUserCount={1}
                startedFiles={new Set()}
                onDownload={vi.fn()}
                onBulkDownload={vi.fn()}
                {...props}
            />
        </main>
    );
}

const render = (props: Props = {}) => act(() => dom.root.render(<Page {...props} />));

const label = (el: Element) => el.getAttribute("aria-label") ?? el.textContent ?? "";
const cards = () => [...dom.host.querySelectorAll<HTMLElement>("[data-tv-card]")];
const card = (name: string) => cards().find((c) => label(c) === name)!;
const header = (name: string) => cards().find((c) => c.hasAttribute("aria-expanded") && c.textContent?.startsWith(name))!;
const button = (name: string) => [...dom.host.querySelectorAll("button")].find((b) => label(b) === name)!;
const enter = (el: Element) => act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const focus = (el: HTMLElement) => act(() => el.focus());
const press = (key: string) => act(() => probe.key(key));
const focused = () => label(document.activeElement!);
const sectionOf = (el: Element) => el.closest("[data-tv-section]")!.getAttribute("data-tv-section");

describe("Soulseek result rows on a TV", () => {
    it("each row is its own section holding its checkbox and its download button", () => {
        render();
        const rows = [...dom.host.querySelectorAll('[data-tv-section="search-soulseek-row"]')];
        expect(rows).toHaveLength(2);
        for (const row of rows) {
            expect([...row.querySelectorAll("[data-tv-card]")].map((c) => c.tagName)).toEqual(["INPUT", "BUTTON"]);
        }
    });

    it("the grouped list's rows are sections the same way, under a header that is a section of its own", () => {
        render();
        act(() => button("group by user").click());
        expect(dom.host.querySelectorAll('[data-tv-section="search-soulseek-row"]')).toHaveLength(2);
        expect(sectionOf(header("peer"))).toBe("search-soulseek-group");
        expect(header("peer").getAttribute("aria-expanded")).toBe("true");
    });

    it("the select-all box and each row's box are named cards", () => {
        render();
        const boxes = cards().filter((c) => c.getAttribute("type") === "checkbox");
        expect(boxes.map(label)).toEqual(["select all shown", "select 01 One", "select 02 Two"]);
        expect(sectionOf(boxes[0])).toBe("search-soulseek-select-all");
    });

    it("a download button without the server's say-so is no card, since a disabled button cannot take focus", () => {
        config.canAcquire = false;
        render();
        const downloads = [...dom.host.querySelectorAll<HTMLButtonElement>('[aria-label="download from soulseek"]')];
        expect(downloads).toHaveLength(2);
        expect(downloads.every((d) => d.disabled && !d.hasAttribute("data-tv-card"))).toBe(true);
    });
});

describe("Soulseek checkboxes on a TV", () => {
    it("the remote's Enter ticks and unticks a box, which a checkbox does not do by itself", () => {
        render();
        const box = () => card("select 02 Two") as HTMLInputElement;
        enter(box());
        expect(box().checked).toBe(true);
        enter(box());
        expect(box().checked).toBe(false);
    });

    it("Enter on the select-all box ticks every shown row", () => {
        render();
        enter(card("select all shown"));
        const boxes = cards().filter((c) => c.getAttribute("type") === "checkbox") as HTMLInputElement[];
        expect(boxes.map((b) => b.checked)).toEqual([true, true, true]);
    });

    it("select-all unticks only the rows it shows, and keeps a tick a filter hides", () => {
        const mixed = [result("A\\01 One.flac"), result("B\\02 Two.mp3", "peer", { format: "mp3", bitrate: 320 })];
        render({ results: mixed });
        enter(card("select 02 Two"));
        act(() => button("FLAC").click());
        enter(card("select all shown"));
        expect((card("select 01 One") as HTMLInputElement).checked).toBe(true);
        enter(card("select all shown"));
        expect((card("select 01 One") as HTMLInputElement).checked).toBe(false);
        act(() => button("All").click());
        expect((card("select 02 Two") as HTMLInputElement).checked).toBe(true);
    });
});

describe("Soulseek filters, sort and bulk download on a TV", () => {
    it("the format filters and view switches are cards in the controls section, above the results", () => {
        render();
        const names = cards().filter((c) => sectionOf(c) === "search-soulseek-controls").map(label);
        expect(names).toEqual(["All", "FLAC", "320+", "256+", "quality", "bitrate", "size", "filename", "flat list", "group by user"]);
        const controls = dom.host.querySelector('[data-tv-section="search-soulseek-controls"]')!;
        expect(controls.compareDocumentPosition(card("select all shown")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("the sort is a select away from a TV, and a row of switches on one, since a native list may not take the remote", () => {
        tv.on = false;
        render();
        expect(dom.host.querySelector('select[aria-label="sort by"]')).not.toBeNull();
        expect(cards().map(label)).not.toContain("size");

        tv.on = true;
        render();
        expect(dom.host.querySelector("select")).toBeNull();
        const switches = () => [...dom.host.querySelectorAll<HTMLElement>('[role="group"][aria-label="sort by"] [data-tv-card]')];
        expect(switches().map(label)).toEqual(["quality", "bitrate", "size", "filename"]);
        expect(switches().map((c) => c.getAttribute("aria-pressed"))).toEqual(["true", "false", "false", "false"]);
        act(() => switches()[2].click());
        expect(switches().map((c) => c.getAttribute("aria-pressed"))).toEqual(["false", "false", "true", "false"]);
    });

    it("the bulk button is a card once a row is ticked, and sends the ticked rows", () => {
        const onBulkDownload = vi.fn();
        render({ onBulkDownload });
        expect(cards().some((c) => c.textContent?.startsWith("Download"))).toBe(false);
        enter(card("select 02 Two"));
        const bulk = cards().find((c) => c.textContent?.includes("Download 1 selected"))!;
        expect(sectionOf(bulk)).toBe("search-soulseek-controls");
        act(() => bulk.click());
        expect(onBulkDownload).toHaveBeenCalledWith([expect.objectContaining({ path: "A\\02 Two.flac" })]);
    });

    it("the bulk button counts only the ticked rows a filter still shows", () => {
        const mixed = [result("A\\01 One.flac"), result("B\\02 Two.mp3", "peer", { format: "mp3", bitrate: 320 })];
        render({ results: mixed });
        enter(card("select 02 Two"));
        expect(dom.host.textContent).toContain("Download 1 selected");
        act(() => button("FLAC").click());
        expect(dom.host.textContent).not.toContain("selected");
    });

    it("a bulk button that is disabled is no card, since it cannot take focus", () => {
        config.canAcquire = false;
        render();
        act(() => (dom.host.querySelector('input[aria-label="select 01 One"]') as HTMLInputElement).click());
        const bulk = [...dom.host.querySelectorAll("button")].find((b) => b.textContent?.includes("Download 1 selected"))!;
        expect(bulk.disabled).toBe(true);
        expect(bulk.hasAttribute("data-tv-card")).toBe(false);
    });
});

describe("Soulseek downloads on a TV", () => {
    it("a file already started keeps its button focusable and ignores the press, so the remote keeps its place", () => {
        const onDownload = vi.fn();
        const started = new Set(["peer:A\\01 One.flac"]);
        render({ onDownload, startedFiles: started });
        const first = button("download started") as HTMLButtonElement;
        expect(button("download from soulseek")).toBeTruthy();
        expect(first.disabled).toBe(false);
        expect(first.hasAttribute("data-tv-card")).toBe(true);
        expect(first.getAttribute("aria-disabled")).toBe("true");
        act(() => first.click());
        expect(onDownload).not.toHaveBeenCalled();
    });

    it("pressing download on a row leaves the focus on that button, and Down still moves on", () => {
        const onDownload = vi.fn();
        render({ onDownload });
        const first = () => dom.host.querySelectorAll<HTMLButtonElement>('[aria-label="download from soulseek"]')[0];
        focus(first());
        act(() => first().click());
        expect(onDownload).toHaveBeenCalledTimes(1);
        render({ onDownload, startedFiles: new Set(["peer:A\\01 One.flac"]) });
        expect(document.activeElement).toBe(button("download started"));
        press("ArrowDown");
        expect(document.activeElement).toBe(button("download from soulseek"));
    });
});

describe("Soulseek files already started", () => {
    const started = new Set(["peer:A\\01 One.flac"]);

    it("download-selected leaves the started rows out of its count and of what it sends", () => {
        const onBulkDownload = vi.fn();
        render({ onBulkDownload, startedFiles: started });
        enter(card("select all shown"));
        const bulk = [...dom.host.querySelectorAll("button")].find((b) => b.textContent?.includes("Download 1 selected"))!;
        act(() => bulk.click());
        expect(onBulkDownload).toHaveBeenCalledWith([expect.objectContaining({ path: "A\\02 Two.flac" })]);
    });

    it("download-selected is gone when every ticked row has already started", () => {
        render({ startedFiles: started });
        enter(card("select 01 One"));
        expect([...dom.host.querySelectorAll("button")].some((b) => b.textContent?.includes("selected"))).toBe(false);
    });

    it("the started row's button says so, is aria-disabled, and stays a card", () => {
        render({ startedFiles: started });
        const done = button("download started");
        expect(done.getAttribute("aria-disabled")).toBe("true");
        expect(done.hasAttribute("data-tv-card")).toBe(true);
        expect(button("download from soulseek").hasAttribute("aria-disabled")).toBe(false);
    });
});

describe("walking the Soulseek page with the remote", () => {
    it("Down from the controls reaches select-all, then the first row, whichever control it left", () => {
        render();
        focus(card("group by user"));
        press("ArrowDown");
        expect(focused()).toBe("select all shown");
        press("ArrowDown");
        expect(focused()).toBe("select 01 One");
    });

    it("from a row, Right and Left swap its box and its download, and Down keeps the column to the next row", () => {
        render();
        focus(card("select 01 One"));
        press("ArrowDown");
        expect(focused()).toBe("select 02 Two");
        press("ArrowRight");
        expect(focused()).toBe("download from soulseek");
        press("ArrowUp");
        expect(document.activeElement).toBe(dom.host.querySelector('[data-tv-section="search-soulseek-row"] button'));
        press("ArrowLeft");
        expect(focused()).toBe("select 01 One");
    });

    it("the bulk button, ticked from the keyboard, is reached with Up from the rows", () => {
        render();
        enter(card("select 01 One"));
        focus(card("select 01 One"));
        press("ArrowUp");
        press("ArrowUp");
        expect(sectionOf(document.activeElement!)).toBe("search-soulseek-controls");
        for (let i = 0; i < 12 && focused() !== "Download 1 selected"; i++) press("ArrowRight");
        expect(focused()).toBe("Download 1 selected");
    });

    it("in the grouped list, a header opens with a press, and Down walks its rows then the next header", () => {
        const peers = [result("A\\01 One.flac", "ann"), result("A\\02 Two.flac", "ann"), result("B\\01 Three.flac", "bob")];
        render({ results: peers });
        act(() => button("group by user").click());
        focus(header("ann"));
        press("ArrowDown");
        expect(focused()).toBe("select 01 One");
        press("ArrowDown");
        expect(focused()).toBe("select 02 Two");
        press("ArrowDown");
        expect(document.activeElement).toBe(header("bob"));
        act(() => header("bob").click());
        expect(header("bob").getAttribute("aria-expanded")).toBe("false");
    });
});

describe("Soulseek results arriving during a search", () => {
    it("a result that sorts above the others does not rebuild their rows under the remote", () => {
        render({ results: [result("A\\01 One.flac", "peer", { bitrate: 500 })], isSearching: true });
        const box = card("select 01 One");
        render({
            results: [result("A\\00 Better.flac", "peer", { bitrate: 900 }), result("A\\01 One.flac", "peer", { bitrate: 500 })],
            isSearching: true,
        });
        expect(card("select 01 One")).toBe(box);
    });
});
