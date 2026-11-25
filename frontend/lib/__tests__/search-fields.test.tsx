/**
 * The two search boxes: the TV search page's and the top bar's. Each is a text box named "search" that takes what is
 * typed and runs the search when the form is submitted; the TV box also hands the remote back (blurs) after a search
 * and shows its hint once there is something to search for.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("@/lib/tv-utils", () => ({ useIsTV: () => true }));

import { TVSearchInput } from "@/features/search/components/TVSearchInput";
import { SearchField } from "@/components/layout/SearchField";

const dom = mountHost();

function type(input: HTMLInputElement, value: string) {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
        set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}
const box = () => dom.host.querySelector<HTMLInputElement>('input[aria-label="search"]')!;
const submit = () => act(async () => dom.host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

describe("TV search box", () => {
    it("is named search, shows its hint once something is typed, and searches the trimmed text then lets go of focus", async () => {
        const onSearch = vi.fn();
        await act(async () => dom.root.render(<TVSearchInput onSearch={onSearch} />));

        expect(dom.host.textContent).not.toContain("press enter to search");
        await act(async () => box().focus());
        type(box(), "  low  ");
        expect(dom.host.textContent).toContain("press enter to search");
        await submit();

        expect(box().placeholder).toBe("press enter to search...");
        expect(onSearch).toHaveBeenCalledWith("low");
        expect(document.activeElement).not.toBe(box());
    });

    it("shows the remote's focus in brand amber, the only cue it has", async () => {
        await act(async () => dom.root.render(<TVSearchInput onSearch={vi.fn()} />));

        expect(box().className).toContain("focus:border-brand");
    });

    it("searches nothing when the box is blank", async () => {
        const onSearch = vi.fn();
        await act(async () => dom.root.render(<TVSearchInput onSearch={onSearch} />));

        type(box(), "   ");
        await submit();

        expect(onSearch).not.toHaveBeenCalled();
    });

    it("starts with the query the page was opened on", async () => {
        await act(async () => dom.root.render(<TVSearchInput initialQuery="slowdive" onSearch={vi.fn()} />));

        expect(box().value).toBe("slowdive");
    });
});

describe("search field", () => {
    it("is named search and passes what is typed and the submit up", async () => {
        const onChange = vi.fn();
        const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
        await act(async () =>
            dom.root.render(<SearchField value="" onChange={onChange} onSubmit={onSubmit} size="default" placeholder="what do you want to play?" />),
        );

        expect(box().placeholder).toBe("what do you want to play?");
        type(box(), "low");
        expect(onChange).toHaveBeenCalledWith("low");
        await submit();
        expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it("takes its hover fill and hint colour from the design tokens, not a hard-coded hex or a palette grey", async () => {
        await act(async () => dom.root.render(<SearchField value="" onChange={vi.fn()} onSubmit={vi.fn()} size="default" />));

        expect(box().className).not.toMatch(/\[#[0-9a-f]{3,8}\]|gray-\d/i);
        expect(box().className).toContain("placeholder:text-[var(--text-muted)]");
        // The same hover fill as the other top-bar buttons, and a resting fill that sits below it so hover shows.
        expect(box().className).toContain("hover:bg-[var(--bg-hover)]");
        expect(box().className).not.toMatch(/(^|\s)bg-\[var\(--bg-hover\)\]/);
        expect(box().className).not.toMatch(/hover:bg-white/);
    });
});
