/**
 * The test environment fails a file that leaves what the next file in its worker would trip over: rows the global
 * sweeps read (`sweepInputsLeft`), and timers or sockets that hold the worker open past the run's end (`trackTimers`,
 * `trackHandles`). Each helper is tested alone, then through the environment's teardown, which is the interface a file
 * meets.
 */
import net from "net";
import { setTimeout as sleep } from "timers/promises";
import { prisma } from "../utils/db";
import { stopOwedOf } from "../services/downloads/jobs";
import { clearDownloads } from "../services/__tests__/helpers/lidarrPipeline";

const { sweepInputsLeft } = require("../__mocks__/sweepInputs.cjs") as {
    sweepInputsLeft: (clients: unknown[]) => Promise<string[]>;
};
const { trackTimers } = require("../__mocks__/openTimers.cjs") as {
    trackTimers: (g: Record<string, unknown>) => {
        pending: () => string[];
        unseen: () => Promise<string[]>;
        endLibraryTimers: () => void;
    };
};
const { trackHandles } = require("../__mocks__/openHandles.cjs") as {
    trackHandles: () => { left: () => Promise<string[]> };
};
const KimaTestEnvironment = require("../__mocks__/test-environment.cjs") as new (
    config: unknown,
    context: unknown,
) => { global: Record<string, any>; setup: () => Promise<void>; teardown: () => Promise<void> };

const USER = "env_guard_user";

async function wipe() {
    await prisma.lidarrReleaseOwed.deleteMany({});
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
}

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(wipe);

afterAll(async () => {
    await wipe();
    await prisma.user.deleteMany({ where: { id: USER } });
});

const owe = () =>
    prisma.lidarrReleaseOwed.create({
        data: { lidarrAlbumId: 4242, mbids: ["mbid-env-guard"], reason: "Removed", createdAt: new Date(Date.now() - 600_000) },
    });

const owingStop = () =>
    prisma.downloadJob.create({
        data: {
            userId: USER,
            subject: "Artist - Album",
            type: "album",
            status: "failed",
            lidarrAlbumId: 4243,
            metadata: { stopOwed: { reason: "Removed", remove: true } },
        },
    });

describe("sweepInputsLeft", () => {
    it("says nothing of a database with no release or stop owed", async () => {
        expect(await sweepInputsLeft([prisma])).toEqual([]);
    });

    it("names a release owed to Lidarr and a job owing it a stop", async () => {
        await owe();
        await owingStop();

        expect(await sweepInputsLeft([prisma])).toEqual([
            "1 release(s) owed to Lidarr (LidarrReleaseOwed)",
            "1 download job(s) owing Lidarr a stop (DownloadJob.metadata.stopOwed)",
        ]);
    });

    it("names every other row the sweeps read: watched batches and imports, and active jobs", async () => {
        const failedImport = await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "p", playlistName: "env guard", status: "failed",
                albumsTotal: 0, tracksTotal: 0, pendingTracks: [],
            },
        });
        const batch = await prisma.discoveryBatch.create({ data: { userId: USER, weekStart: new Date(), targetSongCount: 5, status: "downloading" } });
        await prisma.downloadJob.create({ data: { userId: USER, subject: "A - B", type: "album", status: "processing" } });
        try {
            expect(await sweepInputsLeft([prisma])).toEqual([
                "1 discovery batch(es) downloading or scanning (DiscoveryBatch)",
                "1 Spotify import(s) pending, scanning, downloading, cancelled or failed (SpotifyImportJob)",
                "1 download job(s) pending or processing (DownloadJob)",
            ]);
        } finally {
            await prisma.discoveryBatch.delete({ where: { id: batch.id } });
            await prisma.spotifyImportJob.delete({ where: { id: failedImport.id } });
        }
    });

    it("reads a stop as owed when production does: a string reason, and no look-alike", async () => {
        const shapes = [{ reason: "Removed" }, { reason: 5 }, { reason: null }, {}, "Removed"];
        for (const stopOwed of shapes) {
            await prisma.downloadJob.create({
                data: { userId: USER, subject: "A - B", type: "album", status: "failed", metadata: { stopOwed } },
            });
        }
        const jobs = await prisma.downloadJob.findMany({ where: { userId: USER } });
        const owedByProduction = jobs.filter((job) => stopOwedOf(job)).length;

        expect(owedByProduction).toBe(1);
        expect(await sweepInputsLeft([prisma])).toEqual([
            `${owedByProduction} download job(s) owing Lidarr a stop (DownloadJob.metadata.stopOwed)`,
        ]);
    });

    it("tells a query that failed, rather than turning itself off, and skips only a table that is not there", async () => {
        const failing = { $queryRawUnsafe: async () => { throw new Error("connection refused"); } };
        const noTable = {
            $queryRawUnsafe: async () => { throw Object.assign(new Error("gone"), { meta: { code: "42P01" } }); },
        };

        await expect(sweepInputsLeft([failing])).rejects.toThrow("connection refused");
        expect(await sweepInputsLeft([noTable])).toEqual([]);
    });

    it("has nothing to ask through a file that never opened a database client", async () => {
        await owe();

        expect(await sweepInputsLeft([])).toEqual([]);
        expect(await sweepInputsLeft([{}])).toEqual([]);
    });

    it("finds nothing left by the shared cleanup of the download pipeline tests", async () => {
        await owe();
        await owingStop();

        await clearDownloads(USER);

        expect(await sweepInputsLeft([prisma])).toEqual([]);
    });
});

describe("trackTimers", () => {
    const made: Array<ReturnType<typeof setTimeout>> = [];
    const world = () => ({ setTimeout, setInterval, clearTimeout, clearInterval });
    afterEach(() => {
        for (const t of made.splice(0)) {
            clearTimeout(t);
            clearInterval(t);
        }
    });

    function tracked() {
        const g = world();
        const tracker = trackTimers(g);
        return {
            tracker,
            timeout: (ms: number) => {
                const t = g.setTimeout(() => undefined, ms);
                made.push(t);
                return t;
            },
            interval: (ms: number) => {
                const t = g.setInterval(() => undefined, ms);
                made.push(t);
                return t;
            },
            g,
        };
    }

    it("lists a timeout long enough to hold a worker open, and an interval of any length", () => {
        const { tracker, timeout, interval } = tracked();
        timeout(3000);
        interval(50);

        expect(tracker.pending()).toEqual([
            expect.stringMatching(/^setTimeout\(3000 ms\) at .*testEnvironmentGuards/),
            expect.stringMatching(/^setInterval\(50 ms\) at .*testEnvironmentGuards/),
        ]);
    });

    it("counts the time a timeout has left, not the time it was set for", async () => {
        const { tracker, timeout } = tracked();
        timeout(650);
        expect(tracker.pending()).toHaveLength(1);

        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(tracker.pending()).toEqual([]);
    });

    it("lists nothing for a short timeout, a cleared timer, an unref'd timer or one that already fired", async () => {
        const { tracker, timeout, interval, g } = tracked();
        timeout(100);
        g.clearTimeout(timeout(3000));
        g.clearInterval(interval(50));
        timeout(3000).unref();
        interval(50).unref();
        g.setTimeout(() => undefined, 1);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(tracker.pending()).toEqual([]);
    });

    it("counts a timeout's time left from its last refresh(), and hands the timer back", async () => {
        const { tracker, timeout } = tracked();
        const t = timeout(700);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(tracker.pending()).toEqual([]);

        expect(t.refresh()).toBe(t);

        expect(tracker.pending()).toEqual([expect.stringMatching(/^setTimeout\(700 ms\) at .*testEnvironmentGuards/)]);
    });

    it("lists a fired timeout once refresh() sets it going again", async () => {
        const { tracker, timeout } = tracked();
        const fired = timeout(520);
        await new Promise((resolve) => setTimeout(resolve, 580));
        expect(tracker.pending()).toEqual([]);

        fired.refresh();

        expect(tracker.pending()).toEqual([expect.stringMatching(/^setTimeout\(520 ms\) at .*testEnvironmentGuards/)]);
        expect(await tracker.unseen()).toEqual([]);
    });

    it("lists nothing for a cleared timer that refresh() was called on", async () => {
        const { tracker, timeout, g } = tracked();
        const cleared = timeout(3000);
        g.clearTimeout(cleared);
        cleared.refresh();
        const keptClear = timeout(3000);
        clearTimeout(keptClear);
        keptClear.refresh();

        expect(tracker.pending()).toEqual([]);
        expect(await tracker.unseen()).toEqual([]);
    });

    it("still throws for a callback that is not a function", () => {
        const { g } = tracked();

        expect(() => g.setTimeout("x" as never, 10)).toThrow(/callback/i);
        expect(() => g.setInterval(undefined as never, 10)).toThrow(/callback/i);
    });

    it("ends the interval redis-parser leaves after a large reply, and no other", () => {
        const { tracker, interval, g } = tracked();
        interval(50);
        // The frame's file name is what marks it: a function compiled under redis-parser's own path.
        const fromParser = new Function("g", "return g.setInterval(() => undefined, 50);\n//# sourceURL=/app/node_modules/redis-parser/lib/parser.js");
        made.push(fromParser(g));
        expect(tracker.pending()).toHaveLength(2);

        tracker.endLibraryTimers();

        expect(tracker.pending()).toEqual([expect.stringMatching(/^setInterval\(50 ms\) at .*testEnvironmentGuards/)]);
    });

    it("names a timers/promises timer still waiting once the wait is over", async () => {
        const { tracker } = tracked();
        const stop = new AbortController();
        const waiting = sleep(3000, undefined, { signal: stop.signal }).catch(() => undefined);

        const left = await tracker.unseen();
        stop.abort();
        await waiting;

        expect(left).toEqual(["1 Timeout"]);
    });

    it("names a timer made with a setTimeout kept from before the wrapper", async () => {
        const kept = setTimeout;
        const { tracker } = tracked();
        made.push(kept(() => undefined, 3000));

        expect(await tracker.unseen()).toEqual(["1 Timeout"]);
    });

    it("leaves unnamed a timer the wrapper lists, an unref'd or cleared one, and one that ends inside the wait", async () => {
        const kept = setTimeout;
        const { tracker, timeout } = tracked();
        timeout(3000);
        const stop = new AbortController();
        const waiting = sleep(3000, undefined, { ref: false, signal: stop.signal }).catch(() => undefined);
        kept(() => undefined, 3000).unref();
        clearTimeout(kept(() => undefined, 3000));
        void sleep(150);

        const left = await tracker.unseen();
        stop.abort();
        await waiting;

        expect(left).toEqual([]);
        expect(tracker.pending()).toHaveLength(1);
    });

    it("does not let a timer ended without the wrapper's clear hide one it never saw, or list it as pending", async () => {
        const keptClear = clearTimeout;
        const { tracker, timeout } = tracked();
        keptClear(timeout(3000));
        timeout(3000).close();
        made.push(setTimeout(() => undefined, 3000));

        const left = await tracker.unseen();

        expect(left).toEqual(["1 Timeout"]);
        expect(tracker.pending()).toEqual([]);
    });

    it("passes a callback its arguments, and keeps what util.promisify reads off setTimeout", async () => {
        const { g } = tracked();
        const seen: unknown[] = [];

        g.setTimeout((a: unknown, b: unknown) => seen.push([a, b]), 1, "x", "y");
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(seen).toEqual([["x", "y"]]);
        expect(Object.getOwnPropertySymbols(g.setTimeout)).toEqual(Object.getOwnPropertySymbols(setTimeout));
    });
});

describe("trackHandles", () => {
    const servers: net.Server[] = [];
    const listen = async () => {
        const server = net.createServer();
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        return server;
    };
    afterEach(async () => {
        await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
    });

    it("says nothing when the file opened nothing, or only what it closed", async () => {
        const handles = trackHandles();
        const server = await listen();
        await new Promise((resolve) => server.close(resolve));

        expect(await handles.left()).toEqual([]);
    });

    it("names a server and a socket still open once the wait is over", async () => {
        const handles = trackHandles();
        const server = await listen();
        const socket = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
        await new Promise((resolve) => socket.once("connect", resolve));

        const left = await handles.left();
        socket.destroy();

        expect(left).toEqual(expect.arrayContaining(["1 TCPServerWrap", "2 TCPSocketWrap"]));
    });

    it("lets a handle that closes inside the wait go unnamed, and counts only what the file added", async () => {
        const held = await listen();
        const handles = trackHandles();
        const server = await listen();
        setTimeout(() => server.close(), 150);

        expect(await handles.left()).toEqual([]);
        expect(held.listening).toBe(true);
    });
});

describe("the environment's teardown", () => {
    const made: Array<ReturnType<typeof setTimeout>> = [];
    const open = (testPath: string) => {
        const env = new KimaTestEnvironment(
            { globalConfig: {}, projectConfig: { testEnvironmentOptions: {}, testEnvironment: "node" } },
            { testPath },
        );
        env.global.__reapRedisClients = async () => undefined;
        // The file's own client stays open: the environment closes the ones it is given.
        env.global.__prismaClients = [{ $queryRawUnsafe: prisma.$queryRawUnsafe.bind(prisma), $disconnect: async () => undefined }];
        return env;
    };
    afterEach(() => {
        for (const t of made.splice(0)) clearTimeout(t);
    });

    it("lets a file that left nothing end", async () => {
        await expect(open("/app/src/clean.test.ts").teardown()).resolves.toBeUndefined();
    });

    it("fails a file that left an owed release, naming the file and what is owed", async () => {
        await owe();

        await expect(open("/app/src/leaky.test.ts").teardown()).rejects.toThrow(
            /^\[test-environment\] \/app\/src\/leaky\.test\.ts broke 1 rule\(s\) of the test environment:\n\[sweep-inputs\] .* left 1 release\(s\) owed to Lidarr/,
        );
    });

    it("fails a file that left a long timer, after ending the library's own interval", async () => {
        const env = open("/app/src/slow.test.ts");
        made.push(env.global.setTimeout(() => undefined, 3000));
        const parser = new Function("g", "return g.setInterval(() => undefined, 50);\n//# sourceURL=/app/node_modules/redis-parser/lib/parser.js");
        made.push(parser(env.global));

        const error = (await env.teardown().catch((e: Error) => e)) as Error;

        expect(error.message).toMatch(/broke 1 rule\(s\)/);
        expect(error.message).toMatch(/\[open-timers\] \/app\/src\/slow\.test\.ts left setTimeout\(3000 ms\) at /);
    });

    it("fails a file that left a timers/promises timer, naming the file", async () => {
        const env = open("/app/src/promises.test.ts");
        const stop = new AbortController();
        const waiting = sleep(3000, undefined, { signal: stop.signal }).catch(() => undefined);

        const error = (await env.teardown().catch((e: Error) => e)) as Error;
        stop.abort();
        await waiting;

        expect(error.message).toMatch(/broke 1 rule\(s\)/);
        expect(error.message).toMatch(/\[open-timers\] \/app\/src\/promises\.test\.ts left 1 Timeout open 500 ms after its cleanup/);
    });

    it("fails a file that left a server listening, naming the file and the handle", async () => {
        const env = open("/app/src/listening.test.ts");
        const server = net.createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const error = (await env.teardown().catch((e: Error) => e)) as Error;
        await new Promise((resolve) => server.close(resolve));

        expect(error.message).toMatch(/broke 1 rule\(s\)/);
        expect(error.message).toMatch(/\[open-handles\] \/app\/src\/listening\.test\.ts left 1 TCPServerWrap open /);
    });

    it("still puts back the patched connect when the Redis reaper fails", async () => {
        const patched = net.Socket.prototype.connect;
        const env = open("/app/src/reaper.test.ts");
        env.global.__reapRedisClients = async () => {
            throw new Error("reaper failed");
        };
        await env.setup();
        const during = net.Socket.prototype.connect;

        await expect(env.teardown()).rejects.toThrow("reaper failed");

        expect(during).not.toBe(patched);
        expect(net.Socket.prototype.connect).toBe(patched);
    });

    it("still runs every other check, and reports them with the failure, when the Redis reaper fails", async () => {
        const env = open("/app/src/reaper2.test.ts");
        const disconnect = jest.fn(async () => undefined);
        env.global.__prismaClients = [{ $queryRawUnsafe: prisma.$queryRawUnsafe.bind(prisma), $disconnect: disconnect }];
        env.global.__reapRedisClients = async () => {
            throw new Error("reaper failed");
        };
        let ticks = 0;
        const parser = new Function("g", "tick", "return g.setInterval(tick, 20);\n//# sourceURL=/app/node_modules/redis-parser/lib/parser.js");
        made.push(parser(env.global, () => ticks++));

        await owe();

        const error = (await env.teardown().catch((e: Error) => e)) as Error;
        const after = ticks;
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(error.message).toMatch(/broke 2 rule\(s\)/);
        expect(error.message).toMatch(/\[redis-reaper\] \/app\/src\/reaper2\.test\.ts: .*reaper failed/);
        expect(error.message).toMatch(/\[sweep-inputs\] .* left 1 release\(s\) owed to Lidarr/);
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(ticks).toBe(after);
    });

    it("fails a file whose sweep inputs cannot be read, rather than passing it unchecked", async () => {
        const env = open("/app/src/blind.test.ts");
        env.global.__prismaClients = [{ $queryRawUnsafe: async () => { throw new Error("no database"); }, $disconnect: async () => undefined }];

        await expect(env.teardown()).rejects.toThrow(/\[sweep-inputs\] .*could not read what the sweeps read: no database/);
    });
});
