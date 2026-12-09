/**
 * The address a person reached Kima at, behind the web app's rewrite and any reverse proxy. Through real Express:
 * `X-Kima-Host` and `X-Kima-Proto` come from the web app, `X-Forwarded-*` from a reverse proxy, and either counts only
 * from a sender `trust proxy` trusts.
 */
import express from "express";
import request from "supertest";
import { requestBase, requestHost } from "../requestAddress";

function appWith(trustProxy: boolean | number) {
    const app = express();
    app.set("trust proxy", trustProxy);
    app.get("/", (req, res) => res.json({ host: requestHost(req), base: requestBase(req) }));
    return app;
}

const ROWS = [
    { what: "direct to the backend", headers: { Host: "kima:3006" }, base: "http://kima:3006" },
    {
        what: "through the web app with no outer proxy",
        headers: { Host: "127.0.0.1:3006", "X-Forwarded-Host": "127.0.0.1:3030", "X-Kima-Host": "192.168.1.20:3030", "X-Kima-Proto": "http" },
        base: "http://192.168.1.20:3030",
    },
    {
        what: "through the web app behind an https reverse proxy",
        headers: {
            Host: "127.0.0.1:3006",
            "X-Forwarded-Host": "127.0.0.1:3030",
            "X-Forwarded-Proto": "https",
            "X-Kima-Host": "music.example.com",
            "X-Kima-Proto": "https",
        },
        base: "https://music.example.com",
    },
    {
        what: "through the web app, whose X-Forwarded-Proto and X-Kima-Proto disagree",
        headers: { Host: "127.0.0.1:3006", "X-Forwarded-Proto": "http", "X-Kima-Host": "music.example.com", "X-Kima-Proto": "https" },
        base: "https://music.example.com",
    },
    {
        what: "behind an https reverse proxy, no web app",
        headers: { Host: "kima:3006", "X-Forwarded-Host": "music.example.com, edge", "X-Forwarded-Proto": "https" },
        base: "https://music.example.com",
    },
    {
        what: "through the web app with a scheme that is not http or https",
        headers: { Host: "127.0.0.1:3006", "X-Kima-Host": "music.example.com", "X-Kima-Proto": "javascript" },
        base: "http://music.example.com",
    },
];

describe("a trusted sender", () => {
    it.each(ROWS)("is reached at its own address $what", async (row) => {
        const res = await request(appWith(1)).get("/").set(row.headers);
        expect(res.body.base).toBe(row.base);
    });
});

describe("a carried host that is not host[:port] or a bracketed IPv6 with an optional port", () => {
    it.each([
        ["a space", "music.example.com evil.example"],
        ["a #", "music.example.com#evil"],
        ["a /", "music.example.com/evil"],
        ["an @", "user@evil.example"],
        ["nothing", ""],
        ["a bare colon", "music.example.com:"],
        ["a path after the port", "music.example.com:3030/x"],
    ])("falls back to the Host header for %s", async (_what, carried) => {
        for (const header of ["X-Kima-Host", "X-Forwarded-Host"]) {
            const res = await request(appWith(1)).get("/").set({ Host: "kima:3006", [header]: carried });
            expect(res.body).toEqual({ host: "kima:3006", base: "http://kima:3006" });
        }
    });

    it.each(["music.example.com", "192.168.1.20:3030", "[::1]", "[fd7a:115c::1]:3030", "kima-hub_1.local:8080"])(
        "keeps %s",
        async (carried) => {
            const res = await request(appWith(1)).get("/").set({ Host: "kima:3006", "X-Kima-Host": carried });
            expect(res.body.host).toBe(carried);
        },
    );
});

describe("a sender that `trust proxy` does not trust", () => {
    it("is reached at the Host and scheme the connection itself carried, whatever the headers say", async () => {
        const res = await request(appWith(false))
            .get("/")
            .set({
                Host: "127.0.0.1:3006",
                "X-Forwarded-Host": "evil.example",
                "X-Forwarded-Proto": "https",
                "X-Kima-Host": "evil.example",
                "X-Kima-Proto": "https",
            });
        expect(res.body).toEqual({ host: "127.0.0.1:3006", base: "http://127.0.0.1:3006" });
    });
});
