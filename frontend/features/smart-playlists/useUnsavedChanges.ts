"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

interface LeaveQuestion {
    isOpen: boolean;
    keepEditing: () => void;
    discard: () => void;
}

/**
 * Keeps edits that are not saved from being dropped by a navigation. While edits are unsaved:
 *
 * - a click on a link is held until the user answers whether to drop them;
 * - a history entry of its own sits on top, so Back pops onto the same address and asks instead of leaving (pressing
 *   Back again while the question is open gets past it);
 * - a reload or a closing tab gets the browser's own warning.
 *
 * `confirmLeave` runs a leave at once when nothing is unsaved, and otherwise holds it as the question. `leave` runs
 * one without asking and takes the guard entry down on its way; every leave goes through it, so nothing races its
 * step back. Edits reverted or saved without leaving cost one extra press of Back later, which is the guard entry
 * the page still holds.
 */
export function useUnsavedChanges(dirty: boolean): {
    confirmLeave: (leave: () => void) => void;
    leave: (go: () => void) => void;
    question: LeaveQuestion;
} {
    const router = useRouter();
    const [pending, setPending] = useState<(() => void) | null>(null);
    const armedRef = useRef(false);
    const leavingRef = useRef(false);

    /**
     * Takes the guard entry down and continues once it is gone. The step back lands on the same address, so Next
     * restores it without a navigation and the leave happens on top of it.
     */
    const leave = useCallback((go: () => void) => {
        leavingRef.current = true;
        if (!armedRef.current) {
            go();
            return;
        }
        armedRef.current = false;
        let continued = false;
        const finish = () => {
            if (continued) return;
            continued = true;
            window.removeEventListener("popstate", finish);
            go();
        };
        window.addEventListener("popstate", finish);
        window.history.back();
    }, []);

    // One guard entry per page visit, put up with the first unsaved edit.
    useEffect(() => {
        if (dirty && !armedRef.current && !leavingRef.current) {
            armedRef.current = true;
            window.history.pushState({ ...window.history.state }, "");
        }
    }, [dirty]);

    useEffect(() => {
        if (!dirty) return;
        const beforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", beforeUnload);
        return () => window.removeEventListener("beforeunload", beforeUnload);
    }, [dirty]);

    useEffect(() => {
        if (!dirty) return;
        const onClick = (event: MouseEvent) => {
            if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
            ) {
                return;
            }
            const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
            if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
            const url = new URL(anchor.href, window.location.href);
            if (url.origin !== window.location.origin) return;
            event.preventDefault();
            event.stopPropagation();
            const href = url.pathname + url.search + url.hash;
            setPending(() => () => leave(() => router.push(href)));
        };
        // Capture, before the link's own handler can start the navigation.
        document.addEventListener("click", onClick, true);
        return () => document.removeEventListener("click", onClick, true);
    }, [dirty, leave, router]);

    useEffect(() => {
        if (!dirty) return;
        const onPop = () => {
            if (leavingRef.current) return;
            // Back has landed on the guard entry's twin, the same address, so nothing was lost yet. The leave that
            // finishes the press is one more step back, which reaches the page Back meant.
            armedRef.current = false;
            setPending(() => () => {
                leavingRef.current = true;
                window.history.back();
            });
        };
        window.addEventListener("popstate", onPop);
        return () => window.removeEventListener("popstate", onPop);
    }, [dirty]);

    return {
        leave,
        confirmLeave: (go: () => void) => {
            if (!dirty) {
                leave(go);
                return;
            }
            setPending(() => () => leave(go));
        },
        question: {
            isOpen: pending !== null,
            keepEditing: () => {
                setPending(null);
                // The press consumed the guard entry; a fresh one keeps guarding until the edits are dealt with.
                if (dirty && !armedRef.current && !leavingRef.current) {
                    armedRef.current = true;
                    window.history.pushState({ ...window.history.state }, "");
                }
            },
            discard: () => {
                const go = pending;
                setPending(null);
                go?.();
            },
        },
    };
}
