import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * While `enabled`, calls `onOutside` when a press, or a click made from the keyboard (no press before it), lands
 * outside every element in `refs` (all of them mounted). With `onEscape`, Escape calls it and marks the key used.
 * The latest callbacks and `refs` are used without re-subscribing.
 */
export function useClickOutside(
    refs: ReadonlyArray<RefObject<HTMLElement | null>>,
    onOutside: () => void,
    enabled = true,
    onEscape?: () => void,
): void {
    const latest = useRef({ refs, onOutside, onEscape });
    useLayoutEffect(() => {
        latest.current = { refs, onOutside, onEscape };
    });
    const takesEscape = !!onEscape;
    useEffect(() => {
        if (!enabled) return;
        const outside = (e: Event) => {
            const target = e.target as Node;
            const { refs: current, onOutside: handle } = latest.current;
            if (current.every((ref) => ref.current && !ref.current.contains(target))) handle();
        };
        // A click after a real press has detail >= 1 and was handled on its mousedown; only detail 0 is new.
        const keyboardClick = (e: MouseEvent) => {
            if (e.detail === 0) outside(e);
        };
        const escape = (e: KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented) return;
            e.preventDefault();
            latest.current.onEscape?.();
        };
        document.addEventListener("mousedown", outside);
        document.addEventListener("click", keyboardClick, true);
        if (takesEscape) document.addEventListener("keydown", escape);
        return () => {
            document.removeEventListener("mousedown", outside);
            document.removeEventListener("click", keyboardClick, true);
            document.removeEventListener("keydown", escape);
        };
    }, [enabled, takesEscape]);
}
