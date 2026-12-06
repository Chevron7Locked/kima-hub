import { describe, expect, it } from "vitest";
import { BRAND_GRADIENT_CSS } from "@/lib/brandGradient";

describe("brand gradient", () => {
    it("draws the mark amber at the top to azure at the bottom", () => {
        expect(BRAND_GRADIENT_CSS.startsWith("linear-gradient(180deg, #fca506 2%")).toBe(true);
        expect(BRAND_GRADIENT_CSS.endsWith("#0191c9 98%)")).toBe(true);
    });
});
