/**
 * The players' round play button. A caller that has no buffering or error state (the share page's card) names only
 * whether it plays and what a press does. Every amber fill carries the one on-brand glyph colour, the play button's
 * and the shared Button's alike.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";
import { PlayPauseButton } from "@/components/player/PlayPauseButton";
import { Button } from "@/components/ui/Button";

const dom = mountHost();
const button = () => dom.host.querySelector("button")!;

describe("PlayPauseButton", () => {
    it("plays and pauses from only the playing state and the two presses", () => {
        const onPlay = vi.fn();
        const onPause = vi.fn();
        act(() => dom.root.render(<PlayPauseButton isPlaying={false} onPlay={onPlay} onPause={onPause} />));
        expect(button().getAttribute("aria-label")).toBe("play");
        act(() => button().click());
        expect(onPlay).toHaveBeenCalledTimes(1);

        act(() => dom.root.render(<PlayPauseButton isPlaying onPlay={onPlay} onPause={onPause} />));
        expect(button().getAttribute("aria-label")).toBe("pause");
        act(() => button().click());
        expect(onPause).toHaveBeenCalledTimes(1);
    });

    it("still offers a retry after a playback error and a spinner while buffering", () => {
        act(() => dom.root.render(<PlayPauseButton isPlaying={false} audioError={new Error("x")} onPlay={vi.fn()} onPause={vi.fn()} />));
        expect(button().getAttribute("aria-label")).toBe("retry playback");

        act(() => dom.root.render(<PlayPauseButton isPlaying={false} isBuffering onPlay={vi.fn()} onPause={vi.fn()} />));
        expect(button().getAttribute("aria-label")).toBe("buffering");
    });
});

describe("the on-brand glyph colour", () => {
    it("is one colour on the play button and on the primary Button, not plain black", () => {
        act(() => dom.root.render(<PlayPauseButton isPlaying={false} onPlay={vi.fn()} onPause={vi.fn()} />));
        const play = button().className;
        act(() => dom.root.render(<Button variant="primary">go</Button>));
        const primary = button().className;

        for (const classes of [play, primary]) {
            expect(classes).toContain("text-[var(--color-on-brand)]");
            expect(classes).not.toContain("text-black");
        }
    });
});
