import { readAllowedOrigins } from "../config";

describe("ALLOWED_ORIGINS", () => {
    it("is no origins when unset or blank, which the policy reads as no restriction", () => {
        expect(readAllowedOrigins(undefined)).toEqual([]);
        expect(readAllowedOrigins("")).toEqual([]);
        expect(readAllowedOrigins(" , ")).toEqual([]);
    });

    it("lists each origin as a browser sends it", () => {
        expect(readAllowedOrigins("https://Music.Example.com/, http://localhost:3030 ,,http://192.168.1.20:3030")).toEqual([
            "https://music.example.com",
            "http://localhost:3030",
            "http://192.168.1.20:3030",
        ]);
    });

    it("keeps an entry that is not an http or https address as written, never as the origin \"null\"", () => {
        expect(readAllowedOrigins("null")).toEqual(["null"]);
        expect(readAllowedOrigins("localhost:3030, kima.example.com:3030")).toEqual(["localhost:3030", "kima.example.com:3030"]);
    });
});
