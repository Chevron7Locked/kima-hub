/**
 * A local web server that answers as Lidarr did: it serves the exchanges
 * `scripts/record-lidarr.ts` recorded while Kima ran a scenario against a real
 * Lidarr (fixtures under `__tests__/fixtures/lidarr/`). `at(seq)` winds
 * Lidarr back to that point of the run: each request gets the last reply
 * recorded for it at or before it. A request with no recorded reply gets a
 * 599 naming it, and is kept in `unrecorded`, so a test never runs on an answer
 * nobody recorded. Every request is kept in `asked`, with its body, for the
 * test to check. A 2xx carries the `X-Application-Version` Lidarr sends on
 * every one (the recorder keeps no headers): the version the recording names.
 * A recorded 2xx to an album monitor request made for other albums than the recording was (or other `monitored`)
 * lists the albums it names as asked: the recorded entry with the request's `id` and `monitored`, as Lidarr does.
 */
import fs from "fs";
import http from "http";
import path from "path";
import { isDeepStrictEqual } from "util";
import type { AddressInfo } from "net";

export interface Exchange {
    seq: number;
    at: string;
    method: string;
    path: string;
    request: unknown;
    status: number;
    response: unknown;
}

export interface LidarrScenario {
    name: string;
    recordedWith?: string;
    exchanges: Exchange[];
    webhooks: { eventType: string; payload: any; createdAt: string }[];
}

export function loadScenario(name: string): LidarrScenario {
    const file = path.join(__dirname, "..", "fixtures", "lidarr", `${name}.json`);
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** The method and path a request is answered by. History reads carry the time they start from, which differs on
 * every run, so it is left out. */
export function exchangeKey(method: string, url: string): string {
    const [p, q] = url.split("?");
    const params = new URLSearchParams(q ?? "");
    params.delete("date");
    const rest = params.toString();
    return `${method} ${p}${rest ? `?${rest}` : ""}`;
}

export interface LidarrReplay {
    url: string;
    asked: { method: string; path: string; body: unknown }[];
    /** Every request answered 599 because no reply was recorded for it, as `METHOD path`. */
    unrecorded: string[];
    /** Answer in recorded order, up to and including exchange `upTo`. */
    replay: (upTo: number) => void;
    /** Answer with Lidarr's state at exchange `seq`. */
    at: (seq: number) => void;
    /** Answer 500 to every request with this method whose path starts with `path`, until `allow()`. With `refusedKey`
     * it answers 401 with no body, as Lidarr does to a wrong API key; `refusedKeyBodied`, 401 with a message. */
    refuse: (method: string, path: string, mode?: "refusedKey" | "refusedKeyBodied") => void;
    allow: () => void;
    /** Answers each request with one of these exchanges' method and path (query included) with its reply, ahead of
     * the scenario's own. One lent for a method and path answers any body; of several, only the one recorded with the
     * request's body answers. Kept until the function it returns is called; a refusal still wins. */
    answerFrom: (exchanges: Exchange[]) => () => void;
    /** Runs `act` before answering each request with this method whose path starts with `path`: what happens
     * while Kima waits for Lidarr's answer. Kept for this replay's life: `allow()` does not clear it. */
    whileAsked: (method: string, path: string, act: () => Promise<unknown>) => void;
    close: () => Promise<void>;
}

/** Changes a recorded reply before it goes out, for a value the recording could not know, such as a random secret. */
type ReplyChange = (response: unknown, requestBody: unknown) => unknown;

function listedAsAsked(reply: Exchange, method: string | undefined, url: string, body: any, recorded: unknown): unknown {
    if (reply.status >= 300 || isDeepStrictEqual(reply.request, body)) return recorded;
    if (method !== "PUT" || url !== "/api/v1/album/monitor" || !Array.isArray(recorded) || !recorded.length) return recorded;
    const ids: number[] = body?.albumIds ?? [];
    return ids.map((id) => ({ ...(recorded.find((e) => e?.id === id) ?? recorded[0]), id, monitored: body.monitored }));
}

export async function startLidarrReplay(scenario: LidarrScenario, change?: ReplyChange): Promise<LidarrReplay> {
    const byKey = new Map<string, Exchange[]>();
    for (const e of [...scenario.exchanges].sort((a, b) => a.seq - b.seq)) {
        const k = exchangeKey(e.method, e.path);
        byKey.set(k, [...(byKey.get(k) ?? []), e]);
    }
    let cursor = Infinity;
    let inOrder = false;
    let refused: { method: string; path: string; key?: "refusedKey" | "refusedKeyBodied" }[] = [];
    const meanwhile: { method: string; path: string; act: () => Promise<unknown> }[] = [];
    const borrowed = new Map<string, Exchange[]>();
    const served = new Map<string, number>();

    const lentUnder = (e: Exchange): Exchange[] => borrowed.get(exchangeKey(e.method, e.path)) ?? [];
    const lentFor = (k: string, body: unknown): Exchange | undefined => {
        const all = borrowed.get(k) ?? [];
        return all.length === 1 ? all[0] : all.find((e) => isDeepStrictEqual(e.request, body));
    };

    const pick = (k: string): Exchange | undefined => {
        const recorded = (byKey.get(k) ?? []).filter((e) => e.seq <= cursor);
        if (!inOrder) return recorded.at(-1);
        const next = served.get(k) ?? 0;
        served.set(k, next + 1);
        return recorded[Math.min(next, recorded.length - 1)];
    };

    const lidarr: LidarrReplay = {
        url: "",
        asked: [],
        unrecorded: [],
        replay: (upTo) => {
            cursor = upTo;
            inOrder = true;
            served.clear();
        },
        at: (seq) => {
            cursor = seq;
            inOrder = false;
        },
        refuse: (method, path, mode) => {
            refused.push({ method, path, key: mode });
        },
        allow: () => {
            refused = [];
        },
        answerFrom: (exchanges) => {
            const lend = (e: Exchange, lent: Exchange[]) => borrowed.set(exchangeKey(e.method, e.path), lent);
            exchanges.forEach((e) => lend(e, [...lentUnder(e), e]));
            return () => exchanges.forEach((e) => lend(e, lentUnder(e).filter((b) => b !== e)));
        },
        whileAsked: (method, path, act) => {
            meanwhile.push({ method, path, act });
        },
        close: async () => undefined,
    };
    const server = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const text = Buffer.concat(chunks).toString("utf8");
        const url = req.url ?? "";
        const body = text ? JSON.parse(text) : null;
        lidarr.asked.push({ method: req.method ?? "", path: url, body });
        for (const hook of meanwhile.filter((m) => m.method === req.method && url.startsWith(m.path))) await hook.act();

        const refusal = refused.find((r) => r.method === req.method && url.startsWith(r.path));
        if (refusal?.key === "refusedKey") {
            res.writeHead(401);
            res.end();
            return;
        }
        if (refusal?.key === "refusedKeyBodied") {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ message: "Unauthorized" }));
            return;
        }
        if (refusal) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ message: "refused by the test" }));
            return;
        }
        const k = exchangeKey(req.method ?? "", url);
        const reply = lentFor(k, body) ?? pick(k);
        if (!reply) {
            lidarr.unrecorded.push(`${req.method} ${url}`);
            res.writeHead(599, { "content-type": "text/plain" });
            res.end(`no recorded Lidarr reply for ${req.method} ${url} at or before ${cursor}`);
            return;
        }
        const version = /Lidarr (\d+(?:\.\d+){3})/.exec(scenario.recordedWith ?? "")?.[1] ?? "3.1.6.5079";
        res.writeHead(reply.status, {
            "content-type": "application/json",
            ...(reply.status < 300 ? { "x-application-version": version } : {}),
        });
        const recorded = change ? change(reply.response, body) : reply.response;
        const response = listedAsAsked(reply, req.method, url, body, recorded);
        res.end(response === null ? "" : JSON.stringify(response));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    lidarr.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    lidarr.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
    return lidarr;
}

/** An album Lidarr 3.1.6.5079 did not have, as recorded in `monitor-missing-album`. */
export const DELETED_ALBUM = 2147480000;

/** Lidarr's answers for `DELETED_ALBUM`: a 500 to the unmonitor, a 404 to the album read. */
export function deletedAlbumReplies(): Exchange[] {
    const asked = new Set(["PUT /api/v1/album/monitor", `GET /api/v1/album/${DELETED_ALBUM}`]);
    return loadScenario("monitor-missing-album").exchanges.filter((e) => asked.has(`${e.method} ${e.path}`));
}

/** Lidarr 3.1.0.4875's queue listing nothing, as recorded in `junk-removed` just before its second grab. */
export function emptyQueueReply(): Exchange[] {
    return loadScenario("junk-removed").exchanges.filter((e) => e.seq === 2421);
}
