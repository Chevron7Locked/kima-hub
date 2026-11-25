/**
 * A Button inside a form does not send the form unless it says it is the submit button.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";
import { Button } from "@/components/ui/Button";

const dom = mountHost();

function showForm(buttons: React.ReactNode) {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    act(() => dom.root.render(<form onSubmit={onSubmit}>{buttons}</form>));
    return onSubmit;
}
const button = () => dom.host.querySelector("button")!;

describe("Button in a form", () => {
    it("does not send the form when it is clicked plainly", () => {
        const onSubmit = showForm(<Button>cancel</Button>);
        act(() => button().click());
        expect(onSubmit).not.toHaveBeenCalled();
        expect(button().getAttribute("type")).toBe("button");
    });

    it("sends the form when it says submit", () => {
        const onSubmit = showForm(<Button type="submit">save</Button>);
        act(() => button().click());
        expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it("keeps a click handler working when it does not send the form", () => {
        const onClick = vi.fn();
        const onSubmit = showForm(<Button onClick={onClick}>close</Button>);
        act(() => button().click());
        expect(onClick).toHaveBeenCalledTimes(1);
        expect(onSubmit).not.toHaveBeenCalled();
    });
});
