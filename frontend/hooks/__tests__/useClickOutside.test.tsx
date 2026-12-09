/**
 * A press outside every given element calls back, a press inside any of them does not; so does a keyboard-made click
 * outside (no press before it) and, when asked, Escape. Off while not enabled.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act, useRef } from "react";
import { useClickOutside } from "@/hooks/useClickOutside";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Popover({
    onOutside,
    enabled = true,
    withButton = false,
    onEscape,
}: {
    onOutside: () => void;
    enabled?: boolean;
    withButton?: boolean;
    onEscape?: () => void;
}) {
    const panel = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    useClickOutside(withButton ? [panel, button] : [panel], onOutside, enabled, onEscape);
    return (
        <div>
            <button ref={button} id="button">open</button>
            <div ref={panel} id="panel"><span id="inside">inside</span></div>
            <p id="outside">elsewhere</p>
        </div>
    );
}

let root: Root;
let host: HTMLDivElement;
const press = (id: string) =>
    act(() => {
        document.getElementById(id)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
const keyboardClick = (id: string) =>
    act(() => {
        document.getElementById(id)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
const pointerClick = (id: string) =>
    act(() => {
        document.getElementById(id)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
const pressEscape = (alreadyUsed = false) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    if (alreadyUsed) event.preventDefault();
    act(() => void document.body.dispatchEvent(event));
    return event;
};
const show = (ui: React.ReactElement) => act(() => root.render(ui));

beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

describe("useClickOutside", () => {
    it("calls back on a press outside, not on one inside", () => {
        const onOutside = vi.fn();
        show(<Popover onOutside={onOutside} />);
        press("inside");
        expect(onOutside).not.toHaveBeenCalled();
        press("outside");
        expect(onOutside).toHaveBeenCalledTimes(1);
    });

    it("treats a press on any of the elements as inside", () => {
        const onOutside = vi.fn();
        show(<Popover onOutside={onOutside} withButton />);
        press("button");
        expect(onOutside).not.toHaveBeenCalled();
        press("outside");
        expect(onOutside).toHaveBeenCalledTimes(1);
    });

    it("does nothing while not enabled, and uses the newest callback", () => {
        const first = vi.fn();
        const second = vi.fn();
        show(<Popover onOutside={first} enabled={false} />);
        press("outside");
        expect(first).not.toHaveBeenCalled();
        show(<Popover onOutside={second} enabled />);
        press("outside");
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
    });

    it("closes on a click made from the keyboard outside, once, and not on the click after a press", () => {
        const onOutside = vi.fn();
        show(<Popover onOutside={onOutside} />);
        keyboardClick("inside");
        expect(onOutside).not.toHaveBeenCalled();
        keyboardClick("outside");
        expect(onOutside).toHaveBeenCalledTimes(1);
        press("outside");
        pointerClick("outside");
        expect(onOutside).toHaveBeenCalledTimes(2);
    });

    it("does not close on a keyboard click while not enabled", () => {
        const onOutside = vi.fn();
        show(<Popover onOutside={onOutside} enabled={false} />);
        keyboardClick("outside");
        expect(onOutside).not.toHaveBeenCalled();
    });

    it("calls onEscape on Escape, marks the key used, and leaves a used key alone", () => {
        const onEscape = vi.fn();
        show(<Popover onOutside={vi.fn()} onEscape={onEscape} />);
        const escape = pressEscape();
        expect(onEscape).toHaveBeenCalledTimes(1);
        expect(escape.defaultPrevented).toBe(true);
        pressEscape(true);
        expect(onEscape).toHaveBeenCalledTimes(1);
    });

    it("ignores Escape when no onEscape is given or while not enabled", () => {
        const onOutside = vi.fn();
        show(<Popover onOutside={onOutside} />);
        expect(pressEscape().defaultPrevented).toBe(false);
        expect(onOutside).not.toHaveBeenCalled();
        const onEscape = vi.fn();
        show(<Popover onOutside={onOutside} enabled={false} onEscape={onEscape} />);
        pressEscape();
        expect(onEscape).not.toHaveBeenCalled();
    });
});
