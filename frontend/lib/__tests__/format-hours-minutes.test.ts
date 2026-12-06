import { describe, expect, it } from "vitest";
import { formatHoursMinutes } from "@/lib/format";

describe("formatHoursMinutes", () => {
    it("rounds to the nearest minute", () => {
        expect(formatHoursMinutes(45 * 60 + 29)).toBe("45 min");
        expect(formatHoursMinutes(45 * 60 + 31)).toBe("46 min");
    });

    it("never says 0 min for a short list", () => {
        expect(formatHoursMinutes(20)).toBe("1 min");
    });

    it("gives hours and minutes, dropping 0 min on the hour", () => {
        expect(formatHoursMinutes(2 * 3600 + 5 * 60)).toBe("2 hr 5 min");
        expect(formatHoursMinutes(2 * 3600 + 10)).toBe("2 hr");
        expect(formatHoursMinutes(3600 - 20)).toBe("1 hr");
    });
});
