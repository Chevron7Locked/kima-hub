/**
 * The mini player's 2 px progress bar is a seek control: tap or drag seeks the active media without opening the
 * overlay or starting the card's swipe, the rest of the card still opens it, and the control is a named slider a
 * keyboard can move. Tested through the rendered card, with the hooks mocked, so the assertions are the gestures.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

const media = vi.hoisted(() => ({
    track: { id: "t1" } as { id: string } | null,
    audiobook: null as { id: string } | null,
    podcast: null as { id: string } | null,
    playbackType: "track" as "track" | "audiobook" | "podcast",
    isPlaying: true,
    progress: 50,
    duration: 1000,
    seek: vi.fn(),
    openOverlay: vi.fn(),
    pause: vi.fn(),
    resumeWithGesture: vi.fn(),
}));

vi.mock("@/hooks/usePlayerControls", () => ({
    usePlayerControls: () => ({
        currentTrack: media.track,
        currentAudiobook: media.audiobook,
        currentPodcast: media.podcast,
        playbackType: media.playbackType,
        isPlaying: media.isPlaying,
        isBuffering: false,
        audioError: null,
        progress: media.progress,
        duration: media.duration,
        seek: media.seek,
        pause: media.pause,
        resumeWithGesture: media.resumeWithGesture,
        openOverlay: media.openOverlay,
    }),
}));
vi.mock("@/hooks/useMediaInfo", () => ({
    useMediaInfo: () => ({
        title: "t",
        subtitle: "s",
        coverUrl: null,
        hasMedia: !!(media.track || media.audiobook || media.podcast),
    }),
}));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("@/components/player/VibeToggleButton", () => ({ VibeToggleButton: () => null }));
vi.mock("@/components/player/PlayPauseButton", () => ({ PlayPauseButton: () => null }));

import { MiniPlayer } from "../MiniPlayer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Point {
    identifier: number;
    clientX: number;
}

/** A touch event carrying just what the handlers read from a real one. */
function touchEvent(type: string, touches: Point[], changedTouches: Point[] = touches): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: touches });
    Object.defineProperty(event, "changedTouches", { value: changedTouches });
    return event;
}

let host: HTMLDivElement;
let root: Root;

function mount() {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
        root.render(<MiniPlayer />);
    });
    const slider = host.querySelector('[role="slider"]') as HTMLDivElement | null;
    if (slider) {
        slider.getBoundingClientRect = () =>
            ({ left: 0, top: 0, width: 100, height: 2, right: 100, bottom: 2, x: 0, y: 0, toJSON() {} }) as DOMRect;
    }
    return { slider, card: host.querySelector('[role="region"]') as HTMLDivElement };
}

beforeEach(() => {
    media.track = { id: "t1" };
    media.audiobook = null;
    media.podcast = null;
    media.playbackType = "track";
    media.isPlaying = true;
    media.progress = 50;
    media.duration = 1000;
    media.seek.mockClear();
    media.openOverlay.mockClear();
    media.pause.mockClear();
    media.resumeWithGesture.mockClear();
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

describe("the mini progress bar is a seek slider", () => {
    it("is a named slider carrying the position in the media", () => {
        const { slider } = mount();
        expect(slider).not.toBeNull();
        expect(slider!.getAttribute("aria-label")).toBe("seek");
        expect(slider!.tabIndex).toBe(0);
        expect(slider!.getAttribute("aria-valuemin")).toBe("0");
        expect(slider!.getAttribute("aria-valuemax")).toBe("1000");
        expect(slider!.getAttribute("aria-valuenow")).toBe("500");
        expect(slider!.getAttribute("aria-valuetext")).toBe("8:20 of 16:40");
    });

    it("arrows, Home and End move the media and stay inside the card's keys", () => {
        const outer = vi.fn();
        window.addEventListener("keydown", outer);
        const { slider } = mount();
        const press = (key: string) => {
            const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
            act(() => {
                slider!.dispatchEvent(event);
            });
            return event;
        };

        const arrow = press("ArrowRight");
        press("ArrowLeft");
        press("Home");
        press("End");
        window.removeEventListener("keydown", outer);

        expect(media.seek.mock.calls.map((c) => c[0])).toEqual([505, 495, 0, 1000]);
        expect(arrow.defaultPrevented).toBe(true);
        expect(outer).not.toHaveBeenCalled();
    });

    it("a tap on the bar seeks once: the click a touch raises does not seek again", () => {
        const { slider } = mount();
        act(() => {
            slider!.dispatchEvent(touchEvent("touchstart", [{ identifier: 1, clientX: 30 }]));
            slider!.dispatchEvent(touchEvent("touchend", [], [{ identifier: 1, clientX: 30 }]));
            slider!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 30 }));
        });

        expect(media.seek).toHaveBeenCalledTimes(1);
        expect(media.seek).toHaveBeenLastCalledWith(300);
        expect(media.openOverlay).not.toHaveBeenCalled();
    });

    it("a drag on the bar seeks to the release point without starting the card's swipe", () => {
        const { slider, card } = mount();
        // One act per gesture step, as in a browser: a leaked touchmove would commit swipeOffset before the end.
        act(() => slider!.dispatchEvent(touchEvent("touchstart", [{ identifier: 1, clientX: 20 }])));
        act(() => slider!.dispatchEvent(touchEvent("touchmove", [{ identifier: 1, clientX: 200 }])));
        act(() => slider!.dispatchEvent(touchEvent("touchend", [], [{ identifier: 1, clientX: 200 }])));

        // Released past the right edge: the bar clamps to the end, and the card never moved or minimized.
        expect(media.seek).toHaveBeenCalledTimes(1);
        expect(media.seek).toHaveBeenLastCalledWith(1000);
        expect(card.style.transform).toBe("translateX(0px)");
        expect(host.querySelector('[role="region"]')).not.toBeNull();
        expect(host.querySelector('[aria-label="show player"]')).toBeNull();
        expect(media.openOverlay).not.toHaveBeenCalled();
    });

    it("a drag left along the bar while playing does not open the overlay", () => {
        const { slider } = mount();
        act(() => slider!.dispatchEvent(touchEvent("touchstart", [{ identifier: 1, clientX: 90 }])));
        act(() => slider!.dispatchEvent(touchEvent("touchmove", [{ identifier: 1, clientX: 0 }])));
        act(() => slider!.dispatchEvent(touchEvent("touchend", [], [{ identifier: 1, clientX: 0 }])));

        expect(media.seek).toHaveBeenLastCalledWith(0);
        expect(media.openOverlay).not.toHaveBeenCalled();
        expect(host.querySelector('[role="region"]')).not.toBeNull();
    });

    it("the bar's touch target grows down inside the card, clear of the body's buttons", () => {
        const { slider } = mount();
        // happy-dom has no layout, so the hit area's geometry is the class that carries it: downward from the
        // bar only (overflow-hidden clips above), stopping at the body's first buttons in both orientations.
        expect(slider!.className).toContain("touch-none");
        expect(slider!.className).toContain("before:top-0");
        expect(slider!.className).toContain("before:-bottom-3");
        expect(slider!.className).toContain("landscape-short:before:-bottom-1");
        expect(slider!.className).toContain("z-10");
    });

    it("seeks the podcast and audiobook through the same control", () => {
        media.track = null;
        media.podcast = { id: "p1" };
        media.playbackType = "podcast";
        let { slider } = mount();
        act(() => {
            slider!.dispatchEvent(touchEvent("touchstart", [{ identifier: 1, clientX: 25 }]));
            slider!.dispatchEvent(touchEvent("touchend", [], [{ identifier: 1, clientX: 25 }]));
        });
        expect(media.seek).toHaveBeenLastCalledWith(250);

        act(() => root.unmount());
        media.podcast = null;
        media.audiobook = { id: "a1" };
        media.playbackType = "audiobook";
        ({ slider } = mount());
        act(() => {
            slider!.dispatchEvent(touchEvent("touchstart", [{ identifier: 2, clientX: 75 }]));
            slider!.dispatchEvent(touchEvent("touchend", [], [{ identifier: 2, clientX: 75 }]));
        });
        expect(media.seek).toHaveBeenLastCalledWith(750);
    });
});

describe("the rest of the card behaves as before", () => {
    /** The body row the swipe and tap gestures land on, found through the title it renders. */
    function bodyRow(): HTMLElement {
        const title = host.querySelector("[data-player-title]") as HTMLElement;
        return title.parentElement!.parentElement!;
    }

    function swipe(fromX: number, toX: number) {
        const body = bodyRow();
        act(() => body.dispatchEvent(touchEvent("touchstart", [{ identifier: 9, clientX: fromX }])));
        act(() => body.dispatchEvent(touchEvent("touchmove", [{ identifier: 9, clientX: toX }])));
        act(() => body.dispatchEvent(touchEvent("touchend", [], [{ identifier: 9, clientX: toX }])));
    }

    it("a tap on the card body still opens the overlay and seeks nothing", () => {
        mount();
        act(() => {
            bodyRow().dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(media.openOverlay).toHaveBeenCalledTimes(1);
        expect(media.seek).not.toHaveBeenCalled();
    });

    it("a swipe right on the card body still tucks it into a tab", () => {
        mount();
        swipe(0, 100);
        expect(host.querySelector('[aria-label="show player"]')).not.toBeNull();
        expect(media.seek).not.toHaveBeenCalled();
        expect(media.openOverlay).not.toHaveBeenCalled();
    });

    it("a swipe left on the card body while playing still opens the overlay", () => {
        mount();
        swipe(100, 0);
        expect(media.openOverlay).toHaveBeenCalledTimes(1);
        expect(media.seek).not.toHaveBeenCalled();
    });

    it("a swipe left on the card body while paused still dismisses it", () => {
        media.isPlaying = false;
        mount();
        swipe(100, 0);
        expect(host.querySelector('[role="region"]')).toBeNull();
        expect(document.documentElement.hasAttribute("data-mini-player")).toBe(false);
        expect(media.seek).not.toHaveBeenCalled();
    });
});