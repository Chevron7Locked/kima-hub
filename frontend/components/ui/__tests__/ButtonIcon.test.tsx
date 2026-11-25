/** The shared icon Button styles keep the standard rounded corners; only the top bar makes its own round. */
import { describe, it, expect, afterEach } from "vitest";
import { createRoot } from "react-dom/client";
import React, { act } from "react";
import { Button } from "@/components/ui/Button";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
afterEach(() => {
    host?.remove();
    host = null;
});

async function classesOf(variant: "icon" | "icon-danger") {
    host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<Button variant={variant} aria-label="x" />));
    const classes = (host.querySelector("button")?.getAttribute("class") ?? "").split(/\s+/);
    await act(async () => root.unmount());
    return classes;
}

describe("icon Button styles", () => {
    it.each(["icon", "icon-danger"] as const)("%s is square-cornered, not round", async (variant) => {
        const c = await classesOf(variant);
        expect(c).toContain("rounded-lg");
        expect(c).not.toContain("rounded-full");
        expect(c).toContain("w-11");
        expect(c).toContain("h-11");
    });
});
