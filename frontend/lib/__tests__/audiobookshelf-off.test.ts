/** The client contract names the reply a progress save or clear gets while Audiobookshelf is off. */
import { describe, it, expect } from "vitest";
import { audiobookshelfOff, type ApiError } from "@/lib/api";

const reply = (status: number, error: unknown): ApiError =>
    Object.assign(new Error("Bad Request"), { status, data: { error } });

describe("audiobookshelfOff", () => {
    it("recognises the 400 the server answers while Audiobookshelf is off", () => {
        expect(audiobookshelfOff(reply(400, "Audiobookshelf not enabled"))).toBe(true);
    });

    it("does not recognise another 400, another status with that text, or no reply data", () => {
        expect(audiobookshelfOff(reply(400, "Invalid duration"))).toBe(false);
        expect(audiobookshelfOff(reply(500, "Audiobookshelf not enabled"))).toBe(false);
        expect(audiobookshelfOff(Object.assign(new Error("x"), { status: 400 }))).toBe(false);
    });

    it("does not recognise a thrown value that is not a reply", () => {
        expect(audiobookshelfOff(null)).toBe(false);
        expect(audiobookshelfOff(undefined)).toBe(false);
        expect(audiobookshelfOff("Audiobookshelf not enabled")).toBe(false);
    });
});
