// A card with a description shows it on hover, so a mix card says what the mix is wherever it appears; without one,
// hover shows the title.
import { describe, it, expect, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { Music } from "lucide-react";
import { MediaCard } from "@/components/cards/MediaCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement;

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
});

function hoverText(description?: string) {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => root!.render(<MediaCard title="Late Night" description={description} fallbackIcon={Music} type="track" />));
    return container.querySelector("h3")!.getAttribute("title");
}

describe("a card's hover text", () => {
    it("is the description when there is one", () => {
        expect(hoverText("Slow songs for after midnight")).toBe("slow songs for after midnight");
    });

    it("is the title when there is none", () => {
        expect(hoverText()).toBe("late night");
    });
});
