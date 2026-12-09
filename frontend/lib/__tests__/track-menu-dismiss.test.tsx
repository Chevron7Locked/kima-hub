/**
 * The vibe map's track menu closes on a press or keyboard click outside it, Escape or a wheel turn, stays open on a
 * press inside.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { TrackMenu } from "@/features/vibe/TrackMenu";
import type { MapTrack } from "@/features/vibe/types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const track = { id: "t1", title: "song", artist: "artist" } as unknown as MapTrack;

let root: Root;
let host: HTMLDivElement;
const onClose = vi.fn();

beforeEach(() => {
    onClose.mockClear();
    host = document.createElement("div");
    host.innerHTML = '<p id="outside">elsewhere</p>';
    document.body.appendChild(host);
    root = createRoot(host.appendChild(document.createElement("div")));
    act(() =>
        root.render(
            <TrackMenu track={track} at={{ x: 10, y: 10 }} onClose={onClose} onPlay={vi.fn()} onVibe={vi.fn()} onSimilar={vi.fn()} onSongPath={vi.fn()} />,
        ),
    );
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

const press = (el: Element) => act(() => void el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));

describe("TrackMenu dismissal", () => {
    it("closes on a press outside, not on one inside", () => {
        press(document.querySelector('[role="menu"]')!);
        expect(onClose).not.toHaveBeenCalled();
        press(document.getElementById("outside")!);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closes on a wheel turn", () => {
        act(() => void window.dispatchEvent(new WheelEvent("wheel")));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closes on a click made from the keyboard outside, not on one inside", () => {
        const click = (el: Element) => act(() => void el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
        click(document.querySelector('[role="menuitem"]')!.parentElement!);
        expect(onClose).not.toHaveBeenCalled();
        click(document.getElementById("outside")!);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closes on Escape", () => {
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        act(() => void document.body.dispatchEvent(escape));
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(escape.defaultPrevented).toBe(true);
    });
});
