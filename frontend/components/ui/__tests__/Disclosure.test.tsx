/** A disclosure header says whether its section is open and points at the section it shows (APG Disclosure). */
import { describe, it, expect } from "vitest";
import React, { act, useState } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";
import { Disclosure } from "@/components/ui/Disclosure";

const dom = mountHost();

function Section() {
    const [open, setOpen] = useState(false);
    return (
        <Disclosure open={open} onToggle={() => setOpen((o) => !o)} label="songs in your library" count="(3 files)">
            <p>inside</p>
        </Disclosure>
    );
}

const header = () => dom.host.querySelector("button")!;

describe("Disclosure", () => {
    it("aria-expanded follows the toggle, and aria-controls names the shown region", () => {
        act(() => dom.root.render(<Section />));
        expect(header().getAttribute("type")).toBe("button");
        expect(header().getAttribute("aria-expanded")).toBe("false");
        expect(dom.host.textContent).not.toContain("inside");
        expect(header().textContent).toContain("songs in your library");
        expect(header().textContent).toContain("(3 files)");

        act(() => header().click());
        expect(header().getAttribute("aria-expanded")).toBe("true");
        const region = document.getElementById(header().getAttribute("aria-controls")!);
        expect(region?.textContent).toBe("inside");

        act(() => header().click());
        expect(header().getAttribute("aria-expanded")).toBe("false");
        expect(dom.host.textContent).not.toContain("inside");
    });

    it("a tvSection makes the header the one stop of its own remote section, and none by default", () => {
        act(() => dom.root.render(<Section />));
        expect(dom.host.querySelector("[data-tv-section], [data-tv-card]")).toBeNull();

        act(() =>
            dom.root.render(
                <Disclosure open onToggle={() => {}} label="peer" tvSection="groups">
                    <button>inside</button>
                </Disclosure>,
            ),
        );
        const section = dom.host.querySelector('[data-tv-section="groups"]')!;
        expect([...section.querySelectorAll("[data-tv-card]")]).toEqual([header()]);
    });
});
