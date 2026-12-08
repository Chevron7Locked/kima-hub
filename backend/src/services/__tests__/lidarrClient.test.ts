/**
 * Every Lidarr request is counted and timed by the shared client, with ids in the path folded so each album does not
 * become its own metric series. A reply counts as Lidarr's only when it carries Lidarr's marks (a 2xx the
 * `X-Application-Version` header, an error a JSON `message`); anything else is a fault with no `response`. The
 * replies are the ones recorded from Lidarr 2.14.5.4836 and 3.1.6.5079 and from proxies with no route to Lidarr.
 */

import http from "http";
import type { AddressInfo } from "net";
import { createLidarrClient, isKeyRefused } from "../lidarrClient";
import { lidarrApiCallsTotal, lidarrApiDuration } from "../../utils/metrics";
import {
    LIDARRS,
    PROXIES,
    recordedReply,
    startRecordedAddress,
    type RecordedAddress,
} from "../../__tests__/helpers/lidarrAddresses";

const MISSING = 2147480000;

const count = async (endpoint: string, status: string) =>
    (await lidarrApiCallsTotal.get()).values.find((v) => v.labels.endpoint === endpoint && v.labels.status === status)
        ?.value ?? 0;

/** The error a call ends with; the test fails when the call succeeds. */
async function refusal(call: Promise<unknown>): Promise<any> {
    return call.then(
        () => {
            throw new Error("the call succeeded");
        },
        (error) => error
    );
}

describe.each(LIDARRS)("%s", (who) => {
    let lidarr: RecordedAddress;
    beforeAll(async () => {
        lidarr = await startRecordedAddress(who);
    });
    afterAll(() => lidarr.close());
    const client = () => createLidarrClient(lidarr.url, "key");

    it("answers a read", async () => {
        const reply = await client().get("/api/v1/system/status");

        expect(reply.status).toBe(200);
        expect(reply.data.appName).toBe("Lidarr");
    });

    it("answers a successful delete that has no body", async () => {
        const reply = await client().delete("/api/v1/tag/3");

        expect(reply.status).toBe(200);
        expect(reply.data).toBe("");
    });

    it.each([
        ["an album it does not have", "get", `/api/v1/album/${MISSING}`, 404],
        ["a queue item it does not have", "delete", `/api/v1/queue/${MISSING}`, 404],
        ["an unmonitor of a missing album", "put", "/api/v1/album/monitor", 500],
    ] as const)("keeps its own error for %s", async (_what, method, url, status) => {
        const error = await refusal(method === "put" ? client().put(url, {}) : client()[method](url));

        expect(error.response.status).toBe(status);
        expect(typeof error.response.data.message).toBe("string");
    });

    it("keeps its validation 400, a JSON list of errors with an errorMessage each", async () => {
        const error = await refusal(client().post("/api/v1/artist", {}));

        expect(error.response.status).toBe(400);
        expect(typeof error.response.data[0].errorMessage).toBe("string");
    });

    it("refuses an unknown route's 404, which has the header but no JSON message", async () => {
        const error = await refusal(client().get("/api/v1/nonexistent"));

        expect(error.response).toBeUndefined();
        expect(error.isAxiosError).toBe(true);
        expect(error.message).toBe("The address answered 404, but not as Lidarr");
    });

    it("says its 401 for a wrong key means the API key, and still gives no response", async () => {
        const error = await refusal(createLidarrClient(lidarr.url, "wrong").get("/api/v1/system/status"));

        expect(error.response).toBeUndefined();
        expect(error.isAxiosError).toBe(true);
        expect(error.message).toBe("The address answered 401: check the Lidarr API key");
    });

    it("carries the refused key as a field on its 401, and on no other fault", async () => {
        const wrong = await refusal(createLidarrClient(lidarr.url, "wrong").get("/api/v1/system/status"));
        const unknownRoute = await refusal(createLidarrClient(lidarr.url, "key").get("/api/v1/nonexistent"));

        expect(isKeyRefused(wrong)).toBe(true);
        expect(wrong.keyRefused).toBe(true);
        expect(isKeyRefused(unknownRoute)).toBe(false);
    });
});

describe.each([
    [401, "text/html", "<html><body>401 Authorization Required</body></html>"],
    [403, "text/html", "<html><body>403 Forbidden</body></html>"],
    [403, "application/json", '{"error":"forbidden"}'],
] as const)("a proxy answering %s as %s", (status, type, body) => {
    let server: http.Server;
    let url: string;
    beforeAll(async () => {
        server = http.createServer((_req, res) => res.writeHead(status, { "content-type": type }).end(body));
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));

    it("is a refused API key with no response, and counts as failed", async () => {
        const before = await count("/api/v1/system/status", "failed");
        const error = await refusal(createLidarrClient(url, "key").get("/api/v1/system/status"));

        expect(error.response).toBeUndefined();
        expect(error.message).toBe(`The address answered ${status}: check the Lidarr API key`);
        expect(await count("/api/v1/system/status", "failed")).toBe(before + 1);
    });

    it("carries the refused key as a field", async () => {
        expect(isKeyRefused(await refusal(createLidarrClient(url, "key").get("/api/v1/system/status")))).toBe(true);
    });
});

describe("a 401 that carries Lidarr's own JSON message", () => {
    let server: http.Server;
    let url: string;
    beforeAll(async () => {
        server = http.createServer((_req, res) =>
            res.writeHead(401, { "content-type": "application/json" }).end('{"message":"Unauthorized"}')
        );
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));

    it("is a refused key too, and keeps its response", async () => {
        const error = await refusal(createLidarrClient(url, "key").get("/api/v1/system/status"));

        expect(isKeyRefused(error)).toBe(true);
        expect(error.response.status).toBe(401);
    });
});

describe.each(PROXIES)("%s", (who) => {
    let proxy: RecordedAddress;
    beforeAll(async () => {
        proxy = await startRecordedAddress(who);
    });
    afterAll(() => proxy.close());

    it.each([
        ["GET", "/api/v1/system/status"],
        ["GET", `/api/v1/album/${MISSING}`],
        ["PUT", "/api/v1/album/monitor"],
        ["DELETE", `/api/v1/queue/${MISSING}`],
        ["POST", "/api/v1/artist"],
    ])("answers %s %s with a fault that has no response", async (method, url) => {
        const status = recordedReply(who, method, url)!.status;
        const call = createLidarrClient(proxy.url, "key").request({ method, url, data: method === "PUT" || method === "POST" ? {} : undefined });
        const error = await refusal(call);

        expect(error.response).toBeUndefined();
        expect(error.isAxiosError).toBe(true);
        expect(error.message).toBe(`The address answered ${status}, but not as Lidarr`);
        expect(isKeyRefused(error)).toBe(false);
    });

    it("counts the refused call as failed, not as a success", async () => {
        const before = { failed: await count("/api/v1/system/status", "failed"), ok: await count("/api/v1/system/status", "success") };
        await refusal(createLidarrClient(proxy.url, "key").get("/api/v1/system/status"));

        expect(await count("/api/v1/system/status", "failed")).toBe(before.failed + 1);
        expect(await count("/api/v1/system/status", "success")).toBe(before.ok);
    });
});

describe("the metrics", () => {
    it("count each call under its path with ids folded, and time it", async () => {
        const lidarr = await startRecordedAddress(LIDARRS[0]);
        try {
            const client = createLidarrClient(lidarr.url, "key");
            const before = await count("/api/v1/tag/:id", "success");
            await client.delete("/api/v1/tag/3");
            await client.delete("/api/v1/tag/4");

            expect(await count("/api/v1/tag/:id", "success")).toBe(before + 2);
            const timed = (await lidarrApiDuration.get()).values.find(
                (v) => v.labels.endpoint === "/api/v1/tag/:id" && v.metricName?.endsWith("_count")
            );
            expect(timed?.value).toBeGreaterThanOrEqual(2);
        } finally {
            await lidarr.close();
        }
    });
});

describe("a Lidarr reached through its own redirect (a UrlBase left off)", () => {
    it("is judged on the reply after the redirect", async () => {
        const who = LIDARRS[1];
        const behind = http.createServer((req, res) => {
            const reply = recordedReply(who, req.method ?? "", (req.url ?? "").replace("/lidarr", ""))!;
            res.writeHead(reply.status, {
                "content-type": reply.contentType!,
                ...(reply.applicationVersion ? { "x-application-version": reply.applicationVersion } : {}),
            });
            res.end(JSON.stringify(reply.body));
        });
        await new Promise<void>((resolve) => behind.listen(0, "127.0.0.1", resolve));
        const behindUrl = `http://127.0.0.1:${(behind.address() as AddressInfo).port}`;
        const front = http.createServer((req, res) => {
            res.writeHead(307, { location: `${behindUrl}/lidarr${req.url}` });
            res.end();
        });
        await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
        const client = createLidarrClient(`http://127.0.0.1:${(front.address() as AddressInfo).port}`, "key");

        try {
            expect((await client.get("/api/v1/system/status")).data.appName).toBe("Lidarr");
            expect((await refusal(client.get(`/api/v1/album/${MISSING}`))).response.status).toBe(404);
        } finally {
            await Promise.all([new Promise((r) => front.close(r)), new Promise((r) => behind.close(r))]);
        }
    });
});
