/**
 * The dialog hook's anchored mode, for popovers opened by a button: a press outside the dialog and its anchor closes
 * it, a press on either does not, and focus returns to the anchor even where a tap never focused it (iOS). Without an
 * anchor, a press outside does nothing.
 */
import { describe, expect, it, vi } from "vitest";
import { act, useRef, useState } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";
import { useDialog } from "@/hooks/useDialog";

const dom = mountHost();

function Popover({ anchored, onClose }: { anchored: boolean; onClose?: () => void }) {
    const [open, setOpen] = useState(false);
    const dialogRef = useRef<HTMLDivElement>(null);
    const anchorRef = useRef<HTMLButtonElement>(null);
    useDialog(
        dialogRef,
        open,
        () => {
            onClose?.();
            setOpen(false);
        },
        anchored ? { anchorRef } : undefined,
    );
    return (
        <div>
            <button ref={anchorRef} id="anchor" onClick={() => setOpen((v) => !v)}>
                toggle
            </button>
            <p id="elsewhere">elsewhere</p>
            {open && (
                <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1}>
                    <button id="inside">inside</button>
                </div>
            )}
        </div>
    );
}

const el = (id: string) => document.getElementById(id)!;
const dialog = () => document.querySelector('[role="dialog"]');
const pressDown = (target: Element) =>
    act(() => {
        target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
const show = (anchored: boolean, onClose?: () => void) => act(() => dom.root.render(<Popover anchored={anchored} onClose={onClose} />));

describe("useDialog anchored mode", () => {
    it("closes on a press outside the dialog and its anchor, and not on a press inside either", () => {
        const onClose = vi.fn();
        show(true, onClose);
        act(() => el("anchor").click());
        pressDown(el("inside"));
        pressDown(el("anchor"));
        expect(dialog()).not.toBeNull();
        expect(onClose).not.toHaveBeenCalled();

        pressDown(el("elsewhere"));
        expect(dialog()).toBeNull();
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("leaves the anchor's own toggle to close it, once", () => {
        show(true);
        act(() => el("anchor").click());
        pressDown(el("anchor"));
        act(() => el("anchor").click());
        expect(dialog()).toBeNull();
    });

    it("gives focus back to the anchor on Escape, though the tap that opened it never focused it", () => {
        show(true);
        act(() => el("anchor").click());
        expect(document.activeElement).not.toBe(el("anchor"));
        act(() => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        expect(dialog()).toBeNull();
        expect(document.activeElement).toBe(el("anchor"));
    });

    it("still closes on Escape and keeps a press outside from closing it when there is no anchor", () => {
        show(false);
        act(() => el("anchor").click());
        pressDown(el("elsewhere"));
        expect(dialog()).not.toBeNull();
        act(() => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        expect(dialog()).toBeNull();
    });
});
