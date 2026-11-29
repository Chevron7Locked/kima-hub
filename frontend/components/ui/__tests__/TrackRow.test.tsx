/** A double click or double tap plays the row only on its body; one that starts on a control in it is the control's. */
import { describe, it, expect, afterEach, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { createPortal } from "react-dom";
import React, { act } from "react";
import Link from "next/link";
import { TrackRow } from "@/components/ui/TrackRow";
import { useDoubleTap } from "@/hooks/useDoubleTap";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host?.remove();
    host = null;
    root = null;
});

function Row({ onPlay }: { onPlay: () => void }) {
    const { onTouchEnd, onDoubleClick } = useDoubleTap(onPlay);
    return (
        <TrackRow
            index={0}
            current={false}
            playing={false}
            onPlay={() => {}}
            title="song"
            subtitle={<Link href="/artist/1">artist</Link>}
            columns="grid-cols-[40px_1fr_auto]"
            actions={
                <>
                    <button type="button" aria-label="like">
                        <svg data-testid="like-icon" />
                    </button>
                    <span role="menuitem" data-testid="menuitem">
                        menu
                    </span>
                    {createPortal(<button type="button" aria-label="in portal" />, document.body)}
                </>
            }
            onDoubleClick={onDoubleClick}
            onTouchEnd={onTouchEnd}
            rowProps={{ "data-testid": "row" }}
        />
    );
}

async function render() {
    const onPlay = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(<Row onPlay={onPlay} />));
    return onPlay;
}

function find(selector: string): Element {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`no ${selector}`);
    return el;
}

async function doubleClick(el: Element) {
    await act(async () => {
        el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
}

async function doubleTap(el: Element) {
    await act(async () => {
        el.dispatchEvent(new Event("touchend", { bubbles: true }));
        el.dispatchEvent(new Event("touchend", { bubbles: true }));
    });
}

const controls = [
    ["an action button", "button[aria-label='like']"],
    ["an icon inside an action button", "[data-testid='like-icon']"],
    ["the row's play button", "button[aria-label='play song']"],
    ["a link in the subtitle", "a[href='/artist/1']"],
    ["a menu item", "[data-testid='menuitem']"],
    ["a button portalled out of the row", "button[aria-label='in portal']"],
] as const;

describe("TrackRow play gestures", () => {
    it.each(controls)("a double click on %s does not play the row", async (_name, selector) => {
        const onPlay = await render();
        await doubleClick(find(selector));
        expect(onPlay).not.toHaveBeenCalled();
    });

    it.each(controls)("a double tap on %s does not play the row", async (_name, selector) => {
        const onPlay = await render();
        await doubleTap(find(selector));
        expect(onPlay).not.toHaveBeenCalled();
    });

    it("a double click on the row body plays it", async () => {
        const onPlay = await render();
        await doubleClick(find("[data-testid='row']"));
        expect(onPlay).toHaveBeenCalledTimes(1);
    });

    it("a double tap on the title plays it", async () => {
        const onPlay = await render();
        const title = [...document.querySelectorAll("span")].find((s) => s.textContent === "song")!;
        await doubleTap(title);
        expect(onPlay).toHaveBeenCalledTimes(1);
    });
});
