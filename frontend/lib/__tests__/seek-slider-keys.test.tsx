/**
 * The player's progress bar is a slider a keyboard can move: arrows by 5 s, page keys by 30 s, Home and End to either
 * end, clamped to the song, and the keys don't reach the player's own arrow shortcuts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { SeekSlider } from "@/components/player/SeekSlider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement;

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
});

function draw(props: Partial<React.ComponentProps<typeof SeekSlider>> = {}) {
    const onSeek = vi.fn();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => root!.render(<SeekSlider progress={50} duration={200} hasMedia onSeek={onSeek} {...props} />));
    const slider = container.querySelector<HTMLElement>('[role="slider"]')!;
    const press = (key: string) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        act(() => { slider.dispatchEvent(event); });
        return event;
    };
    return { slider, onSeek, press };
}

describe("seek slider keys", () => {
    it("names itself and its time for a screen reader", () => {
        const { slider } = draw();
        expect(slider.getAttribute("aria-label")).toBe("seek");
        expect(slider.tabIndex).toBe(0);
        expect(slider.getAttribute("aria-valuenow")).toBe("100");
        expect(slider.getAttribute("aria-valuemax")).toBe("200");
        expect(slider.getAttribute("aria-valuetext")).toBe("1:40 of 3:20");
    });

    it("arrows move 5 s, page keys 30 s, Home and End to the ends", () => {
        const { onSeek, press } = draw();
        press("ArrowRight");
        press("ArrowLeft");
        press("PageUp");
        press("PageDown");
        press("Home");
        press("End");
        expect(onSeek.mock.calls.map((c) => c[0])).toEqual([105, 95, 130, 70, 0, 200]);
    });

    it("stays inside the song", () => {
        const { onSeek, press } = draw({ progress: 99 });
        press("PageUp");
        expect(onSeek).toHaveBeenCalledWith(200);
    });

    it("keeps its keys from the player's shortcuts", () => {
        const outer = vi.fn();
        window.addEventListener("keydown", outer);
        const { press } = draw();
        const event = press("ArrowRight");
        window.removeEventListener("keydown", outer);
        expect(event.defaultPrevented).toBe(true);
        expect(outer).not.toHaveBeenCalled();
    });

    it("does nothing with no song loaded, and leaves the tab order", () => {
        const { slider, onSeek, press } = draw({ hasMedia: false });
        press("ArrowRight");
        expect(onSeek).not.toHaveBeenCalled();
        expect(slider.tabIndex).toBe(-1);
    });
});
