/**
 * The vibe page's typed search survives a layout flip, which remounts the whole page, and is gone once the person
 * has really left it. Real hook and real React roots; the flip is one render that swaps the page's key.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React, { act, useState } from "react";
import { readKeptSearchQuery, useKeepSearchQuery } from "@/features/vibe/keptSearchQuery";
import { mountHost } from "./helpers/dom";

const dom = mountHost();

function Page() {
    const [query, setQuery] = useState(readKeptSearchQuery);
    useKeepSearchQuery(query);
    return (
        <>
            <p data-testid="q">{query}</p>
            <button data-testid="type" onClick={() => setQuery("signal")} />
            <button data-testid="clear" onClick={() => setQuery("")} />
        </>
    );
}
const shown = () => dom.host.querySelector('[data-testid="q"]')?.textContent;
const press = (id: string) => act(() => dom.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());

beforeEach(() => {
    vi.useFakeTimers();
    // Each test starts from a page that was left, whatever the one before kept.
    act(() => dom.root.render(<Page key="reset" />));
    press("clear");
    act(() => dom.root.render(<p>elsewhere</p>));
    act(() => { vi.runAllTimers(); });
});
afterEach(() => { vi.useRealTimers(); });

describe("the vibe page's kept search", () => {
    it("is still there when the page is remounted by a layout flip", () => {
        act(() => dom.root.render(<Page key="desktop" />));
        press("type");
        act(() => dom.root.render(<Page key="phone" />));
        expect(shown()).toBe("signal");
        act(() => { vi.runAllTimers(); });
        expect(readKeptSearchQuery()).toBe("signal");
    });

    it("is dropped once the page has been left", () => {
        act(() => dom.root.render(<Page />));
        press("type");
        act(() => dom.root.render(<p>elsewhere</p>));
        act(() => { vi.runAllTimers(); });
        expect(readKeptSearchQuery()).toBe("");
        act(() => dom.root.render(<Page />));
        expect(shown()).toBe("");
    });

    it("follows a cleared search", () => {
        act(() => dom.root.render(<Page />));
        press("type");
        press("clear");
        act(() => dom.root.render(<Page key="phone" />));
        expect(shown()).toBe("");
    });
});
