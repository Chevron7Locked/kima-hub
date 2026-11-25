/** A section header's note: one muted line under the heading, shown only when given. */
import { describe, it, expect } from "vitest";
import React, { act } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";
import { SectionHeader } from "@/components/ui/SectionHeader";

const dom = mountHost();

describe("SectionHeader note", () => {
    it("puts the note in its own line right after the heading row", () => {
        act(() => dom.root.render(<SectionHeader title="by mood" note="mood stations fill in as features are built" />));
        const note = dom.host.querySelector("p");
        expect(note?.textContent).toBe("mood stations fill in as features are built");
        expect(note?.previousElementSibling?.querySelector("h2")?.textContent).toBe("by mood");
    });

    it("renders no note line without one", () => {
        act(() => dom.root.render(<SectionHeader title="by mood" />));
        expect(dom.host.querySelector("p")).toBeNull();
    });
});
