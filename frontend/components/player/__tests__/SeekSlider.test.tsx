import { describe, it, expect, vi, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { SeekSlider } from "../SeekSlider";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

interface Point {
    identifier: number;
    clientX: number;
}

/** A touch event carrying just what the slider's handlers read from a real one. */
function touchEvent(type: string, touches: Point[], changedTouches: Point[] = touches): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: touches });
    Object.defineProperty(event, "changedTouches", { value: changedTouches });
    return event;
}

let host: HTMLDivElement;
let root: Root;
const onSeek = vi.fn();

function mount(overrides: Partial<React.ComponentProps<typeof SeekSlider>> = {}) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
        root.render(
            <SeekSlider progress={0} duration={1000} onSeek={onSeek} hasMedia {...overrides} />,
        );
    });
    const slider = host.querySelector('[role="slider"]') as HTMLDivElement;
    slider.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 100, height: 4, right: 100, bottom: 4, x: 0, y: 0, toJSON() {} }) as DOMRect;
    return slider;
}

afterEach(() => {
    act(() => root.unmount());
    host.remove();
    onSeek.mockClear();
});

describe("SeekSlider touch input", () => {
    it("a drag seeks to where the finger was released, even before React commits touchstart", () => {
        const slider = mount();
        // Dispatched in one turn: the touchend arrives before any render of the touchstart's state.
        act(() => {
            slider.dispatchEvent(touchEvent("touchstart", [{ identifier: 7, clientX: 20 }]));
            slider.dispatchEvent(touchEvent("touchmove", [{ identifier: 7, clientX: 50 }]));
            slider.dispatchEvent(touchEvent("touchend", [], [{ identifier: 7, clientX: 60 }]));
        });

        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenLastCalledWith(600);
    });

    it("a quick tap seeks without needing a render in between", () => {
        const slider = mount();
        act(() => {
            slider.dispatchEvent(touchEvent("touchstart", [{ identifier: 1, clientX: 50 }]));
            slider.dispatchEvent(touchEvent("touchend", [], [{ identifier: 1, clientX: 50 }]));
        });

        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenLastCalledWith(500);
    });

    it("a cancelled touch seeks nothing, clears the drag and leaves the slider ready for the next one", () => {
        const slider = mount();
        act(() => {
            slider.dispatchEvent(touchEvent("touchstart", [{ identifier: 3, clientX: 30 }]));
        });
        expect(host.querySelector('[class*="-top-8"]')).not.toBeNull();
        act(() => {
            slider.dispatchEvent(touchEvent("touchcancel", [], [{ identifier: 3, clientX: 30 }]));
        });
        expect(host.querySelector('[class*="-top-8"]')).toBeNull();
        expect(onSeek).not.toHaveBeenCalled();

        act(() => {
            slider.dispatchEvent(touchEvent("touchstart", [{ identifier: 4, clientX: 40 }]));
            slider.dispatchEvent(touchEvent("touchend", [], [{ identifier: 4, clientX: 40 }]));
        });
        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenLastCalledWith(400);
    });

    it("the click a touch raises afterwards does not seek a second time", () => {
        const slider = mount();
        act(() => {
            slider.dispatchEvent(touchEvent("touchstart", [{ identifier: 5, clientX: 20 }]));
            slider.dispatchEvent(touchEvent("touchend", [], [{ identifier: 5, clientX: 30 }]));
            slider.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 30 }));
        });

        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenLastCalledWith(300);
    });
});

describe("SeekSlider touch target", () => {
    it("opts out of browser scrolling and gives the compact bar a taller hit area", () => {
        const slider = mount();
        expect(slider.className).toContain("touch-none");
        expect(slider.className).toContain("before:-inset-y-1.5");
    });

    it("gives the full-screen player a thumb-sized hit area", () => {
        const slider = mount({ variant: "overlay", showHandle: false });
        expect(slider.className).toContain("touch-none");
        expect(slider.className).toContain("before:-inset-y-5");
    });
});

describe("SeekSlider mouse input", () => {
    it("a quick click seeks once, at the clicked place", () => {
        const slider = mount();
        act(() => {
            slider.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 50 }));
            window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 50 }));
            slider.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 50 }));
        });

        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenLastCalledWith(500);
    });

    it("a drag seeks to where the mouse was released", () => {
        const slider = mount();
        act(() => {
            slider.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 10 }));
            window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 60 }));
            window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 70 }));
            slider.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 70 }));
        });

        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenLastCalledWith(700);
    });
});
