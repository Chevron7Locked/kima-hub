// Every spinner draws its own gradient: two spinners of one size on a page get different ids, so one inside a hidden
// parent cannot blank the other.
import { afterEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { GradientSpinner } from "@/components/ui/GradientSpinner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement;

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
});

describe("GradientSpinner", () => {
    it("gives two spinners of the same size different gradient ids, each stroke pointing at its own", () => {
        container = document.body.appendChild(document.createElement("div"));
        root = createRoot(container);
        act(() =>
            root!.render(
                <>
                    <div style={{ display: "none" }}>
                        <GradientSpinner size="sm" />
                    </div>
                    <GradientSpinner size="sm" />
                </>,
            ),
        );
        const svgs = Array.from(container.querySelectorAll("svg"));
        expect(svgs).toHaveLength(2);
        const ids = svgs.map((s) => s.querySelector("linearGradient")!.id);
        expect(ids[0]).not.toBe(ids[1]);
        svgs.forEach((svg, i) => {
            expect(svg.querySelector("circle")!.getAttribute("stroke")).toBe(`url(#${ids[i]})`);
        });
    });
});
