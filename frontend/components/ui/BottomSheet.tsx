"use client";

import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useDialog } from "@/hooks/useDialog";
import { useLatest } from "@/hooks/useLatest";
import { cn } from "@/lib/cn";

interface BottomSheetProps {
    /** The sheet's spoken name. */
    label: string;
    /** The button that opened it: a press on it is not a press outside, and focus goes back to it on close. */
    anchorRef: RefObject<HTMLElement | null>;
    onClose: () => void;
    /** A media query; once the window matches it the sheet closes (the page then shows the controls itself). */
    closeFrom: string;
    id?: string;
    /** The sheet's own element, for a caller that moves focus inside it. */
    sheetRef?: RefObject<HTMLDivElement | null>;
    /** Layout and padding of the content, including the bottom padding that clears the home indicator. */
    className?: string;
    children: ReactNode;
}

/**
 * A phone's modal sheet along the bottom edge, over a scrim, rendered while mounted. Escape, a press outside, Tab kept
 * inside and a still page come from `useDialog`. The scrim is inside the dialog's element and closes on its own click,
 * so a tap on the dimmed page is used up closing the sheet and never reaches what is under it.
 */
export function BottomSheet({ label, anchorRef, onClose, closeFrom, id, sheetRef, className, children }: BottomSheetProps) {
    const wrapRef = useRef<HTMLDivElement>(null);
    useDialog(wrapRef, true, onClose, { anchorRef });

    const onCloseRef = useLatest(onClose);
    useEffect(() => {
        const wide = window.matchMedia?.(closeFrom);
        const onWide = () => {
            if (wide?.matches) onCloseRef.current();
        };
        wide?.addEventListener?.("change", onWide);
        return () => wide?.removeEventListener?.("change", onWide);
    }, [closeFrom, onCloseRef]);

    // Portalled: the page's scrolling area would clip it, and the page animates a transform.
    return createPortal(
        <div ref={wrapRef}>
            <div
                aria-hidden
                data-testid="sheet-scrim"
                onClick={onClose}
                className="fixed inset-0 z-(--z-dropdown) bg-black/50 animate-fade-in"
            />
            <div
                id={id}
                ref={sheetRef}
                role="dialog"
                aria-modal
                aria-label={label}
                className={cn(
                    "fixed inset-x-0 bottom-0 z-(--z-dropdown) flex flex-col rounded-t-2xl border border-b-0 border-[var(--border-subtle)] bg-[var(--bg-secondary)] animate-panel-up",
                    className,
                )}
            >
                {children}
            </div>
        </div>,
        document.body,
    );
}
