/** The phone bottom sheet: a tap on the dimmed page is used up closing it, and nothing beneath gets the click. */
import { describe, it, expect, vi } from "vitest";
import React, { act, useRef, useState } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";
import { BottomSheet } from "@/components/ui/BottomSheet";

const dom = mountHost();

function Page({ onBeneath, onClose }: { onBeneath: () => void; onClose?: () => void }) {
    const [open, setOpen] = useState(true);
    const anchorRef = useRef<HTMLButtonElement>(null);
    return (
        <>
            <button type="button" onClick={onBeneath}>
                beneath
            </button>
            <button type="button" ref={anchorRef} onClick={() => setOpen(true)}>
                opener
            </button>
            {open && (
                <BottomSheet
                    label="sheet"
                    anchorRef={anchorRef}
                    closeFrom="(min-width: 640px)"
                    onClose={() => {
                        onClose?.();
                        setOpen(false);
                    }}
                >
                    <button type="button">inside</button>
                </BottomSheet>
            )}
        </>
    );
}

const sheet = () => document.querySelector('[role="dialog"]');
const scrim = () => document.querySelector<HTMLElement>('[data-testid="sheet-scrim"]')!;

describe("BottomSheet", () => {
    it("keeps the sheet and its scrim on a tap's pointerdown, so the scrim takes the click and closes it", () => {
        const onBeneath = vi.fn();
        act(() => dom.root.render(<Page onBeneath={onBeneath} />));

        act(() => {
            scrim().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        });
        // Still covering the page when the click comes, so the click lands on it and not on what is under it.
        expect(sheet()).not.toBeNull();
        expect(scrim()).not.toBeNull();

        act(() => scrim().click());
        expect(sheet()).toBeNull();
        expect(onBeneath).not.toHaveBeenCalled();
    });

    it("closes on a press outside both the sheet and its scrim, and on Escape", () => {
        act(() => dom.root.render(<Page onBeneath={() => {}} />));
        act(() => {
            document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        });
        expect(sheet()).toBeNull();

        act(() => dom.root.render(<></>));
        act(() => dom.root.render(<Page onBeneath={() => {}} />));
        act(() => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        expect(sheet()).toBeNull();
    });

    it("closes once the window is as wide as closeFrom", () => {
        const listeners: (() => void)[] = [];
        const mql = { matches: false, addEventListener: (_: string, l: () => void) => listeners.push(l), removeEventListener: () => {} };
        const matchMedia = vi.fn(() => mql);
        vi.stubGlobal("matchMedia", matchMedia);
        function Wide() {
            const [open, setOpen] = useState(true);
            const anchorRef = useRef<HTMLButtonElement>(null);
            return open ? (
                <BottomSheet label="sheet" anchorRef={anchorRef} closeFrom="(min-width: 640px)" onClose={() => setOpen(false)}>
                    <button type="button">inside</button>
                </BottomSheet>
            ) : null;
        }
        act(() => dom.root.render(<Wide />));
        expect(matchMedia).toHaveBeenCalledWith("(min-width: 640px)");
        mql.matches = true;
        act(() => listeners.forEach((l) => l()));
        expect(sheet()).toBeNull();
        vi.unstubAllGlobals();
    });
});
