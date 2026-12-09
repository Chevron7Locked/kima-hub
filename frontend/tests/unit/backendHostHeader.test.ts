// @vitest-environment node
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import nextConfig from "../../next.config";
import { config, proxy } from "../../proxy";

/** The request headers the backend would see for what `proxy` returns (Next's override protocol). */
function carried(headers: Record<string, string>): Record<string, string> {
    const res = proxy(new NextRequest("http://127.0.0.1:3030/api/auth/login", { headers }));
    const names = (res.headers.get("x-middleware-override-headers") ?? "").split(",");
    const out: Record<string, string> = {};
    for (const name of names) {
        const value = res.headers.get(`x-middleware-request-${name}`);
        if (value !== null) out[name] = value;
    }
    return out;
}

describe("the host the backend is told the browser asked for", () => {
    it("is the outer proxy's X-Forwarded-Host, which Next's rewrite replaces with its own Host", () => {
        const sent = carried({ host: "127.0.0.1:3030", "x-forwarded-host": "kima.mydomain.org" });
        expect(sent["x-kima-host"]).toBe("kima.mydomain.org");
    });

    it("is the first of several forwarded hosts", () => {
        const sent = carried({ host: "kima:3030", "x-forwarded-host": "kima.mydomain.org, edge.internal" });
        expect(sent["x-kima-host"]).toBe("kima.mydomain.org");
    });

    it("is the Host the browser used when no proxy sits in front", () => {
        expect(carried({ host: "192.168.1.20:3030" })["x-kima-host"]).toBe("192.168.1.20:3030");
    });

    it("cannot be set by the client", () => {
        const sent = carried({ host: "192.168.1.20:3030", "x-kima-host": "evil.example" });
        expect(sent["x-kima-host"]).toBe("192.168.1.20:3030");
    });

    it("carries the scheme the outer proxy served, first of several", () => {
        const sent = carried({ host: "kima:3030", "x-forwarded-proto": "https, http" });
        expect(sent["x-kima-proto"]).toBe("https");
    });

    it("carries the request's own scheme when no proxy sits in front", () => {
        expect(carried({ host: "192.168.1.20:3030" })["x-kima-proto"]).toBe("http");
    });

    it("carries a scheme the client cannot set", () => {
        const sent = carried({ host: "192.168.1.20:3030", "x-kima-proto": "https" });
        expect(sent["x-kima-proto"]).toBe("http");
    });

    it("runs for every path next.config.ts rewrites to the backend", async () => {
        const rewrites = await (await nextConfig()).rewrites!();
        const sources = (Array.isArray(rewrites) ? rewrites : (rewrites.afterFiles ?? [])).map(
            (r: { source: string }) => r.source
        );
        expect(sources.length).toBeGreaterThan(0);
        for (const source of sources) {
            const root = source.match(/^\/[a-z]+/)![0];
            expect(config.matcher.some((m) => m === root || m.startsWith(`${root}/`))).toBe(true);
        }
    });
});
