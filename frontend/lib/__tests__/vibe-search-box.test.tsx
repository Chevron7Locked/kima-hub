/**
 * The vibe page's one search box, as the desktop toolbar and the phone sheet use it: typing sends the query after a
 * pause, the arrows and Enter pick a match, and clearing empties the box. Real component and hook; nothing stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React, { act } from "react";
import { VibeSearchBox } from "@/features/vibe/VibeSearchBox";
import type { LibraryMatches } from "@/features/vibe/librarySearch";
import type { MapTrack } from "@/features/vibe/types";
import { mountHost } from "./helpers/dom";

const dom = mountHost();

const song = (id: string, title: string): MapTrack => ({
    id, x: 0, y: 0, z: 0, colour: 0, title, artist: "Mira Vale", artistId: "ar1", albumId: "al1",
    coverUrl: null, dominantMood: "calm", moods: {}, energy: null, valence: null,
});
const top = [song("a", "Signal One"), song("b", "Signal Two")];
const matches: LibraryMatches = { ids: new Set(["a", "b"]), count: 2, top };

const input = () => dom.host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const clearButton = () => dom.host.querySelector<HTMLButtonElement>('button[aria-label="clear search"]');
const options = () => [...dom.host.querySelectorAll('[role="option"]')];

function type(text: string) {
    act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input(), text);
        input().dispatchEvent(new Event("input", { bubbles: true }));
    });
}
function press(key: string, init: KeyboardEventInit = {}) {
    act(() => {
        input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    });
}

type Props = Partial<React.ComponentProps<typeof VibeSearchBox>>;
function show(props: Props = {}) {
    const onSearch = vi.fn();
    const onPick = vi.fn();
    const onClear = vi.fn();
    const render = (next: Props = {}) =>
        act(() =>
            dom.root.render(
                <VibeSearchBox
                    variant="toolbar"
                    onSearch={onSearch}
                    results={matches}
                    onPick={onPick}
                    onClear={onClear}
                    clearSignal={0}
                    {...props}
                    {...next}
                />,
            ),
        );
    render();
    return { onSearch, onPick, onClear, render };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe.each(["toolbar", "sheet"] as const)("vibe search box, %s", (variant) => {
    it("sends what is typed once typing stops", () => {
        const { onSearch } = show({ variant });
        type(" sig ");
        act(() => vi.advanceTimersByTime(150));
        expect(onSearch).toHaveBeenLastCalledWith("sig");
    });

    it("lists the matches for a query of two letters or more", () => {
        show({ variant });
        act(() => input().focus());
        type("s");
        expect(options()).toHaveLength(0);
        type("si");
        expect(options().map((o) => o.textContent)).toEqual(["Signal OneMira Vale", "Signal TwoMira Vale"]);
        expect(input().getAttribute("aria-expanded")).toBe("true");
    });

    it("the arrow keys move through the matches and Enter picks the one marked", () => {
        const { onPick } = show({ variant });
        act(() => input().focus());
        type("sig");
        expect(input().getAttribute("aria-activedescendant")).toBe("vibe-result-0");
        press("ArrowDown");
        expect(input().getAttribute("aria-activedescendant")).toBe("vibe-result-1");
        expect(options()[1].getAttribute("aria-selected")).toBe("true");
        press("Enter");
        expect(onPick).toHaveBeenCalledWith("b");
    });

    it("the up arrow steps back, and stops at the first match", () => {
        const { onPick } = show({ variant });
        act(() => input().focus());
        type("sig");
        press("ArrowDown");
        press("ArrowUp");
        press("ArrowUp");
        expect(input().getAttribute("aria-activedescendant")).toBe("vibe-result-0");
        press("Enter");
        expect(onPick).toHaveBeenCalledWith("a");
    });

    it("leaves Enter to an input method that is composing text", () => {
        const { onPick } = show({ variant });
        act(() => input().focus());
        type("sig");
        press("Enter", { isComposing: true });
        expect(onPick).not.toHaveBeenCalled();
    });

    it("names the list it controls only while the list is showing", () => {
        show({ variant });
        act(() => input().focus());
        expect(input().hasAttribute("aria-controls")).toBe(false);
        type("sig");
        expect(input().getAttribute("aria-controls")).toBe("vibe-search-results");
    });

    it("clicking a match picks it", () => {
        const { onPick } = show({ variant });
        act(() => input().focus());
        type("sig");
        act(() => (options()[1] as HTMLElement).click());
        expect(onPick).toHaveBeenCalledWith("b");
    });

    it("leaves Escape to an input method that is composing text", () => {
        const { onClear } = show({ variant });
        type("sig");
        press("Escape", { isComposing: true });
        expect(input().value).toBe("sig");
        expect(onClear).not.toHaveBeenCalled();
    });

    it("the clear button empties the box and says so", () => {
        const { onClear } = show({ variant });
        expect(clearButton()).toBeNull();
        type("sig");
        act(() => clearButton()!.click());
        expect(input().value).toBe("");
        expect(onClear).toHaveBeenCalledTimes(1);
        expect(clearButton()).toBeNull();
    });

    it("Escape clears a typed query, and does nothing in an empty box", () => {
        const { onClear } = show({ variant });
        press("Escape");
        expect(onClear).not.toHaveBeenCalled();
        type("sig");
        press("Escape");
        expect(input().value).toBe("");
        expect(onClear).toHaveBeenCalledTimes(1);
    });

    it("a new clear signal empties the box", () => {
        const { render } = show({ variant });
        type("sig");
        render({ clearSignal: 1 });
        expect(input().value).toBe("");
    });
});

describe("vibe search box, toolbar", () => {
    it("closes its matches when the box loses focus, and keeps the query", () => {
        show();
        act(() => input().focus());
        type("sig");
        expect(options()).toHaveLength(2);
        act(() => input().blur());
        expect(options()).toHaveLength(0);
        expect(input().getAttribute("aria-expanded")).toBe("false");
        expect(input().value).toBe("sig");
    });

    it("leaves Enter alone while its matches are closed", () => {
        const { onPick } = show();
        act(() => input().focus());
        type("sig");
        act(() => input().blur());
        const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
        act(() => void input().dispatchEvent(enter));
        expect(onPick).not.toHaveBeenCalled();
        expect(enter.defaultPrevented).toBe(false);
    });

    it("shows the matches only while the box has focus, and a pick closes them but keeps the query", () => {
        const { onPick } = show();
        act(() => input().focus());
        type("sig");
        expect(options()).toHaveLength(2);
        press("Enter");
        expect(onPick).toHaveBeenCalledWith("a");
        expect(options()).toHaveLength(0);
        expect(input().value).toBe("sig");
    });
});

describe("vibe search box, sheet", () => {
    it("shows its children until a search has matches, and a pick empties the box", () => {
        const { onPick } = show({ variant: "sheet", children: <p data-testid="idle">actions</p> });
        expect(dom.host.querySelector('[data-testid="idle"]')).not.toBeNull();
        type("sig");
        expect(dom.host.querySelector('[data-testid="idle"]')).toBeNull();
        expect(options()).toHaveLength(2);
        press("Enter");
        expect(onPick).toHaveBeenCalledWith("a");
        expect(input().value).toBe("");
        expect(dom.host.querySelector('[data-testid="idle"]')).not.toBeNull();
    });

    it("tells its host what is typed, so the sheet can open to show the matches", () => {
        const onType = vi.fn();
        show({ variant: "sheet", onType });
        type("sig");
        expect(onType).toHaveBeenLastCalledWith("sig");
    });

    it("keeps its matches out of reach while inert (the sheet at its lowest stop)", () => {
        show({ variant: "sheet", inert: true });
        type("sig");
        expect(dom.host.querySelector('[role="listbox"]')!.hasAttribute("inert")).toBe(true);
    });
});

describe.each(["toolbar", "sheet"] as const)("vibe search box, %s, mounted with a query already typed", (variant) => {
    it("starts with that query, and keeps searching for it instead of searching for nothing", () => {
        const { onSearch } = show({ variant, initialQuery: "sig" });
        expect(input().value).toBe("sig");
        act(() => vi.advanceTimersByTime(150));
        expect(onSearch).toHaveBeenCalledWith("sig");
        expect(onSearch).not.toHaveBeenCalledWith("");
    });

    it("keeps the query across the page flipping to the other layout", () => {
        const { onSearch, render } = show({ variant: variant === "sheet" ? "toolbar" : "sheet" });
        type("sig");
        act(() => vi.advanceTimersByTime(150));
        expect(onSearch).toHaveBeenLastCalledWith("sig");
        act(() => dom.root.render(null));
        render({ variant, initialQuery: "sig" });
        expect(input().value).toBe("sig");
        act(() => vi.advanceTimersByTime(150));
        expect(onSearch).toHaveBeenLastCalledWith("sig");
    });
});
