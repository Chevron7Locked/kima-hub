/** The column names over a song list sit on the rows' grid: number, title, the caller's columns, then the length. */
import { describe, it, expect, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { TrackListHeader } from "@/components/ui/TrackRow";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host?.remove();
    host = null;
    root = null;
});

async function render(node: React.ReactNode): Promise<HTMLElement> {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(node));
    return host.firstElementChild as HTMLElement;
}

describe("TrackListHeader", () => {
    it("names the number, title, the caller's columns and the length, in that order", async () => {
        const header = await render(
            <TrackListHeader
                columns="md:grid-cols-[40px_1fr_1fr_80px_80px]"
                extras={["Album", <span key="match" className="text-center">Match</span>]}
            />,
        );
        expect([...header.children].map((cell) => cell.textContent)).toEqual(["#", "Title", "Album", "Match", "Duration"]);
        expect(header.children[3].className).toBe("text-center");
    });

    it("shows from the medium breakpoint up, on the rows' grid", async () => {
        const header = await render(<TrackListHeader columns="md:grid-cols-[40px_1fr_80px]" />);
        expect(header.className).toContain("hidden md:grid");
        expect(header.className).toContain("md:grid-cols-[40px_1fr_80px]");
        expect([...header.children].map((cell) => cell.textContent)).toEqual(["#", "Title", "Duration"]);
    });

    it("takes the rows' own padding in place of its own", async () => {
        const header = await render(<TrackListHeader columns="md:grid-cols-[40px_1fr_80px]" className="px-3" />);
        expect(header.className).toContain("px-3");
        expect(header.className).not.toContain("px-4");
    });
});
