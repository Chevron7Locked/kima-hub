/**
 * The vibe map's mood legend. Wide, it is a row of mood chips; compact, one chip that opens the list as a dialog,
 * which closes on Escape or a press outside, keeps Tab inside, and gives focus back to the chip.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";
import { MoodLegend } from "@/features/vibe/MoodLegend";
import type { MapTrack } from "@/features/vibe/types";

const dom = mountHost();
const track = (id: string, dominantMood: string) => ({ id, dominantMood }) as MapTrack;
const tracks = [track("1", "moodHappy"), track("2", "moodHappy"), track("3", "moodSad")];

function show(props: Partial<React.ComponentProps<typeof MoodLegend>> = {}) {
    const handlers = { onPreview: vi.fn(), onToggle: vi.fn() };
    act(() => dom.root.render(<MoodLegend tracks={tracks} trackCount={3} activeMood={null} compact {...handlers} {...props} />));
    return handlers;
}
const chip = () => dom.host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const open = () => {
    chip().focus();
    act(() => chip().click());
};
const press = (key: string, shiftKey = false) =>
    act(() => {
        (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    });

describe("mood legend", () => {
    it("wide, lists each mood with its count, largest first, and toggles one when it is clicked", () => {
        const { onToggle } = show({ compact: false });
        const chips = [...dom.host.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")];
        expect(chips.map((c) => c.textContent)).toEqual([expect.stringMatching(/upbeat.*2/i), expect.stringMatching(/melancholic.*1/i)]);
        act(() => chips[1].click());
        expect(onToggle).toHaveBeenCalledWith("moodSad");
    });

    it("compact, opens the list on the chip, and picking a mood toggles it and closes the list", () => {
        const { onToggle } = show();
        expect(dialog()).toBeNull();
        open();
        expect(dialog()!.getAttribute("aria-label")).toBe("moods in your library");
        expect(dialog()!.getAttribute("aria-modal")).toBe("true");
        expect(chip().getAttribute("aria-expanded")).toBe("true");

        act(() => dialog()!.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click());
        expect(onToggle).toHaveBeenCalledWith("moodHappy");
        expect(dialog()).toBeNull();
    });

    it("still previews a mood when it is hovered in the open list", () => {
        const { onPreview } = show();
        open();
        const mood = dialog()!.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
        act(() => {
            mood.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expect(onPreview).toHaveBeenCalledWith("moodHappy");
    });

    it("clears the preview when the mouse leaves the open list", () => {
        const { onPreview } = show();
        open();
        const mood = dialog()!.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
        act(() => {
            mood.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expect(onPreview).toHaveBeenLastCalledWith("moodHappy");
        act(() => {
            dialog()!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });
        expect(onPreview).toHaveBeenLastCalledWith(null);
    });

    it("closes on Escape and gives focus back to the chip", () => {
        show();
        open();
        press("Escape");
        expect(dialog()).toBeNull();
        expect(document.activeElement).toBe(chip());
    });

    it("drops the preview when the open list closes, however it closes", () => {
        const { onPreview } = show();
        open();
        const hover = () =>
            act(() => {
                dialog()!.querySelector("button[aria-pressed]")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            });
        hover();
        onPreview.mockClear();
        press("Escape");
        expect(onPreview).toHaveBeenLastCalledWith(null);

        open();
        hover();
        onPreview.mockClear();
        act(() => dialog()!.querySelector<HTMLButtonElement>('[aria-label="close moods"]')!.click());
        expect(onPreview).toHaveBeenLastCalledWith(null);
    });

    it("gives focus back to the chip when a tap opened it without focusing the chip", () => {
        show();
        act(() => chip().click());
        press("Escape");
        expect(document.activeElement).toBe(chip());
    });

    it("closes on a press outside but not inside, and on the close button", () => {
        show();
        open();
        act(() => {
            dialog()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        });
        expect(dialog()).not.toBeNull();
        act(() => {
            document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        });
        expect(dialog()).toBeNull();

        open();
        act(() => dialog()!.querySelector<HTMLButtonElement>('[aria-label="close moods"]')!.click());
        expect(dialog()).toBeNull();
        expect(document.activeElement).toBe(chip());
    });

    it("keeps Tab inside the list, wrapping past either end", () => {
        show();
        open();
        const stops = [...dialog()!.querySelectorAll<HTMLElement>("button")];
        stops[stops.length - 1].focus();
        press("Tab");
        expect(document.activeElement).toBe(stops[0]);
        press("Tab", true);
        expect(document.activeElement).toBe(stops[stops.length - 1]);
    });
});
