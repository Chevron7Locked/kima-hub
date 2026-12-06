import { describe, expect, it } from "vitest";
import { isTyping } from "@/lib/typing-target";

const el = (tag: string) => document.createElement(tag);

describe("isTyping", () => {
    it.each(["input", "textarea", "select"])("treats a key in a %s as text", (tag) => {
        expect(isTyping(el(tag))).toBe(true);
    });

    it("treats a key in an editable element as text", () => {
        const div = el("div");
        div.contentEditable = "true";
        document.body.appendChild(div);
        expect(isTyping(div)).toBe(true);
        div.remove();
    });

    it("leaves keys on buttons, the page and no target to the shortcuts", () => {
        expect(isTyping(el("button"))).toBe(false);
        expect(isTyping(document.body)).toBe(false);
        expect(isTyping(null)).toBe(false);
        expect(isTyping(window)).toBe(false);
    });
});
