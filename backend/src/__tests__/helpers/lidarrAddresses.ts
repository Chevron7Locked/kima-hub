/**
 * A local web server that answers as one recorded address did: a Lidarr (2.14.5.4836 or 3.1.6.5079), or a reverse
 * proxy with no route to Lidarr (Traefik, nginx, Caddy), each recorded by hand with the same requests
 * (`fixtures/lidarr-replies/addresses.json`: status, content type, `X-Application-Version`, body). A request with no
 * recorded reply gets a 599 naming it. Every request is kept in `asked`.
 */
import fs from "fs";
import http from "http";
import path from "path";
import type { AddressInfo } from "net";

interface Reply {
    status: number;
    contentType: string | null;
    applicationVersion: string | null;
    body: unknown;
}

type Recording = { answers: Record<string, Record<string, Reply>> };

const recorded: Recording = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "fixtures", "lidarr-replies", "addresses.json"), "utf8")
);

export const ADDRESSES = Object.keys(recorded.answers);
export const LIDARRS = ADDRESSES.filter((who) => who.startsWith("Lidarr "));
export const LIDARR_3 = LIDARRS.find((who) => who.includes("3.1.6.5079"))!;
export const PROXIES = ADDRESSES.filter((who) => !who.startsWith("Lidarr "));

export interface RecordedAddress {
    url: string;
    asked: { method: string; path: string }[];
    close: () => Promise<void>;
}

/** The recorded reply to a request; a request made with the key "wrong" gets the reply to a wrong key. */
export function recordedReply(who: string, method: string, url: string, apiKey?: string): Reply | undefined {
    const replies = recorded.answers[who];
    if (apiKey === "wrong") return replies["GET /api/v1/system/status with a wrong key"];
    const pathOnly = url.split("?")[0].replace(/\/tag\/\d+$/, "/tag/:id");
    return replies[`${method} ${pathOnly}`];
}

export async function startRecordedAddress(who: string): Promise<RecordedAddress> {
    const address: RecordedAddress = { url: "", asked: [], close: async () => undefined };
    const server = http.createServer((req, res) => {
        const url = req.url ?? "";
        address.asked.push({ method: req.method ?? "", path: url });
        req.resume();
        const reply = recordedReply(who, req.method ?? "", url, String(req.headers["x-api-key"] ?? ""));
        if (!reply) {
            res.writeHead(599, { "content-type": "text/plain" });
            res.end(`no recorded reply from ${who} for ${req.method} ${url}`);
            return;
        }
        res.writeHead(reply.status, {
            ...(reply.contentType ? { "content-type": reply.contentType } : {}),
            ...(reply.applicationVersion ? { "x-application-version": reply.applicationVersion } : {}),
        });
        res.end(reply.body === null ? "" : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    address.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
    return address;
}
