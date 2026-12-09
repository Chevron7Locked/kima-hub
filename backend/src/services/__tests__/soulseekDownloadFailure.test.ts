/**
 * A Soulseek transfer whose connection fails reaches the download service with the connection's real cause, so
 * the service sorts it (connection reset, timeout...) and cools the peer down. The reader is driven by chunks;
 * there is no socket.
 */
import { EventEmitter } from "events";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import stream from "stream";

import { prisma } from "../../utils/db";
import { invalidateSystemSettingsCache, SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT } from "../../utils/systemSettings";
import { redisClient } from "../../utils/redis";
import { closeClient } from "../../utils/closeRedisClient";
import { queues } from "../../workers/queues";
import { closeQueue } from "../../__tests__/helpers/closeQueue";
import type {
    DownloadWithToken,
    SlskDownloadEventEmitter,
} from "../../lib/soulseek/downloads";
import { FileTransferReader } from "../../lib/soulseek/fileTransfer";
import { PeerFaultError } from "../../lib/soulseek/errors";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import PQueue from "p-queue";
import { soulseekDownloadsTotal } from "../../utils/metrics";
import { logger } from "../../utils/logger";
import { config, useMusicFolder } from "../../config";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { acquisitionService, MAX_ACQUISITION_MS } from "../acquisitionService";
import { lidarrService } from "../lidarr";
import { UNEXPECTED_FAILURE } from "../downloads/failureReason";
import { musicBrainzService } from "../musicbrainz";
const DISK_REASON: Record<string, string> = {
    ENOSPC: "The disk is full",
    EDQUOT: "The disk is full",
    EROFS: "The disk is read-only",
};

// The Soulseek client under test is built with no sockets: the server and listen connections are stubbed.
jest.mock("../../lib/soulseek/server");
jest.mock("../../lib/soulseek/listen");

let before: Record<string, unknown> | null;
let soulseekService: typeof import("../soulseek").soulseekService;
let dir: string;

beforeAll(async () => {
    before = await prisma.systemSettings.findUnique({ where: { id: "default" } });
    // Soulseek starts connecting as it loads when it is enabled; it is not.
    await prisma.systemSettings.upsert({ where: { id: "default" }, create: { id: "default", soulseekEnabled: false }, update: { soulseekEnabled: false } });
    invalidateSystemSettingsCache();
    ({ soulseekService } = await import("../soulseek"));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "kima-slsk-"));
});

afterAll(async () => {
    if (before) await prisma.systemSettings.update({ where: { id: "default" }, data: before as any });
    else await prisma.systemSettings.deleteMany({ where: { id: "default" } });
    invalidateSystemSettingsCache();
    soulseekService.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
    await Promise.all(queues.map((q) => closeQueue(q)));
    await closeClient(redisClient);
});

afterEach(() => {
    jest.restoreAllMocks();
    (soulseekService as any).client = null;
});

const TOKEN_HEX = "deadbeef";
const AGAIN_MBID = "d0484284-1ee7-4157-951a-50f003cbcfb4";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeDownload(): DownloadWithToken {
    return {
        status: "connected",
        username: "peer",
        filename: "a.flac",
        receivedBytes: 0n,
        stream: new stream.PassThrough(),
        events: new EventEmitter() as SlskDownloadEventEmitter,
        requestQueuePosition: () => {},
        queuePosition: 0,
        token: TOKEN_HEX,
        totalBytes: 10n,
    } as DownloadWithToken;
}

/** A transfer in progress through the service, and the reader that feeds it. */
async function startTransfer() {
    const service = soulseekService as any;
    const download = makeDownload();
    const reader = new FileTransferReader({
        findDownload: () => download,
        reply: () => {},
        end: () => {},
        drop: () => {},
        settle: () => {},
        pause: () => {},
        resume: () => {},
    });
    service.client = { download: async () => download, removeDownload: jest.fn() };
    jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
    const markUserFailed = jest.spyOn(service, "markUserFailed").mockResolvedValue(undefined);
    const categorize = jest.spyOn(service, "categorizeError");
    const result = service.downloadTrack(
        { username: "peer", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
        path.join(dir, "a.flac"),
    ) as Promise<{ success: boolean; error?: string }>;
    while (download.stream.listenerCount("error") === 0) await tick();
    reader.push(Buffer.concat([Buffer.from(TOKEN_HEX, "hex"), Buffer.from("abc")]));
    return { reader, result, markUserFailed, categorize };
}

it("sorts a reset connection as a connection failure and cools the peer down", async () => {
    expectLog("error");
    const t = await startTransfer();
    // the socket's 'error' and 'close' arrive back to back, error first
    t.reader.fail(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    t.reader.close();

    const result = await t.result;
    expect(result).toEqual({ success: false, error: "The connection to the Soulseek peer broke" });
    expect(t.categorize).toHaveBeenCalledTimes(1);
    expect(t.categorize.mock.results[0].value).toEqual({ type: "connection", skipUser: true });
    expect(t.markUserFailed).toHaveBeenCalledWith("peer");
});

/** The hidden `.part` files written beside `dest`: each try gives its own a name of its own, not `dest`'s. */
const HIDDEN_PART = /^\.[0-9a-f-]{36}\.part$/;
const partsBeside = (dest: string) => fs.readdirSync(path.dirname(dest)).filter((n) => HIDDEN_PART.test(n));

/**
 * Runs downloadTrack for a fake download; `onPipe` fires once the service has attached everything, while the
 * write stream is still opening. `folderAtDest` puts a folder where the file is written, so it cannot be.
 * `closedAtHandOver`: the client has already let go of the download, its stream closed, when it hands it over.
 * `removeThrows`: taking the download off the client's list throws.
 */
async function runEarly(
    name: string,
    onPipe: (download: DownloadWithToken) => void,
    options: {
        timeout?: number; folderAtDest?: boolean; recordingFails?: boolean; existing?: string; signal?: AbortSignal;
        keep?: () => Promise<boolean>; closedAtHandOver?: boolean; removeThrows?: boolean; waitingForTurn?: boolean;
    } = {},
) {
    expectLog("error");
    const service = soulseekService as any;
    const download = makeDownload();
    (download as any).username = name;
    // `waitingForTurn`: the client still holds the download back for its turn to ask when it hands it over
    if (options.waitingForTurn) download.waitingForTurn = true;
    // the write stream is still opening when the failure arrives: microtasks run before the file system answers
    const pipe = download.stream.pipe.bind(download.stream);
    (download.stream as any).pipe = (dest: any) => {
        const piped = pipe(dest);
        queueMicrotask(() => onPipe(download));
        return piped;
    };
    const removeDownload = jest.fn(() => {
        if (options.removeThrows) throw new Error("list gone");
    });
    const handOver = async () => {
        if (options.closedAtHandOver) {
            download.stream.destroy();
            await new Promise((resolve) => setImmediate(resolve));
        }
        return download;
    };
    service.client = { download: handOver, removeDownload };
    jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
    const markUserFailed = jest.spyOn(service, "markUserFailed");
    // `recordingFails`: noting the peer's failure throws (the database is down)
    if (options.recordingFails) markUserFailed.mockRejectedValue(new Error("db down"));
    else markUserFailed.mockResolvedValue(undefined);
    const limit = service.DOWNLOAD_TIMEOUT_INITIAL;
    if (options.timeout !== undefined) service.DOWNLOAD_TIMEOUT_INITIAL = options.timeout;
    const dest = path.join(dir, `${name}.flac`);
    // the file is written beside its destination and moved in, so the folder goes where the file is written
    if (options.folderAtDest) {
        jest.spyOn(crypto, "randomUUID").mockReturnValue("blocked-0000-0000-0000-000000000000");
        fs.mkdirSync(path.join(path.dirname(dest), ".blocked-0000-0000-0000-000000000000.part"), { recursive: true });
    }
    // `existing`: a good file is already at the destination
    if (options.existing !== undefined) fs.writeFileSync(dest, options.existing);
    let result;
    try {
        result = await service.downloadTrack(
            { username: name, filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
            dest,
            0,
            false,
            { signal: options.signal, keep: options.keep },
        );
    } finally {
        service.DOWNLOAD_TIMEOUT_INITIAL = limit;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
        result,
        download,
        dest,
        removeDownload,
        markUserFailed,
        cooledDown: service.userConnectionCooldowns.has(name) as boolean,
        leftBehind: fs.existsSync(dest) || partsBeside(dest).some((n) => !fs.statSync(path.join(dir, n)).isDirectory()),
        partLeft: partsBeside(dest).some((n) => !fs.statSync(path.join(dir, n)).isDirectory()),
    };
}

/** The peer sends the whole file, in the same breath as the connection opens. */
function sendWholeFile(download: DownloadWithToken) {
    const reader = new FileTransferReader({
        findDownload: () => download,
        reply: () => {},
        end: () => {},
        drop: () => {},
        settle: () => {},
        pause: () => {},
        resume: () => {},
    });
    reader.push(Buffer.concat([Buffer.from(TOKEN_HEX, "hex"), Buffer.alloc(10, 1)]));
}

describe("a failed download leaves no partial file", () => {
    it("after an error on the download's events, even one that arrives while the file is opening", async () => {
        const { result, leftBehind } = await runEarly("events-err", (d) =>
            d.events.emit("error", new Error("peer went away")),
        );
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
        expect(leftBehind).toBe(false);
    });

    it("after an error on the stream, even one that arrives while the file is opening", async () => {
        const { result, leftBehind } = await runEarly("stream-err", (d) => d.stream.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })));
        expect(result).toEqual({ success: false, error: "The connection to the Soulseek peer broke" });
        expect(leftBehind).toBe(false);
    });

    it("after a timeout", async () => {
        const { result, leftBehind } = await runEarly("timed-out", () => {}, { timeout: 1 });
        expect(result).toEqual({ success: false, error: "Download timed out" });
        expect(leftBehind).toBe(false);
    });
});

describe("a failed transfer's reason", () => {
    it("says the connection broke when the peer closes it mid-transfer", async () => {
        const { result } = await runEarly("closed", (d) =>
            d.events.emit("error", new PeerFaultError("Connection closed before transfer completed", "connection")),
        );
        expect(result).toEqual({ success: false, error: "The connection to the Soulseek peer broke" });
    });

    it("fails at once, leaving the peer alone, when its client lets go of it mid-transfer", async () => {
        // A dropped client closes each download's stream bare: no end, no error.
        const { result, markUserFailed, leftBehind } = await runEarly("client-dropped", (d) => d.stream.destroy(),
            { timeout: 3_000 });
        expect(result).toEqual({ success: false, error: "The Soulseek connection closed before the download finished" });
        expect(markUserFailed).not.toHaveBeenCalled();
        expect(leftBehind).toBe(false);
    });

    it("still gives its real reason when taking it off the client's list throws", async () => {
        const { result, download } = await runEarly("remove-throws", (d) => d.stream.destroy(),
            { timeout: 3_000, removeThrows: true });
        expect(result).toEqual({ success: false, error: "The Soulseek connection closed before the download finished" });
        expect(download.stream.destroyed).toBe(true);
    });

    it("fails at once, leaving the peer alone, when its client let go of it before handing it over", async () => {
        const { result, markUserFailed, leftBehind } = await runEarly("dropped-at-hand-over", () => {},
            { timeout: 3_000, closedAtHandOver: true });
        expect(result).toEqual({ success: false, error: "The Soulseek connection closed before the download finished" });
        expect(markUserFailed).not.toHaveBeenCalled();
        expect(leftBehind).toBe(false);
    });

    it("does not blame the peer for a plain error that only says its connection closed", async () => {
        const { result } = await runEarly("plain-closed", (d) =>
            d.events.emit("error", new Error("Connection closed before transfer completed")),
        );
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
    });

    it("does not blame the peer for a fault of the server's own, whatever its message says", async () => {
        class DatabaseError extends Error {}
        const { result } = await runEarly("own-fault", (d) =>
            d.events.emit("error", new DatabaseError("Timed out fetching a new connection from the pool")),
        );
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
    });

    it("does not blame the peer for a file of this machine's that is missing", async () => {
        const missing = Object.assign(new Error("ENOENT: no such file or directory, open '/downloads/a.flac'"), {
            code: "ENOENT",
            syscall: "open",
        });
        const { result } = await runEarly("own-file", (d) => d.events.emit("error", missing));
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
    });
});

describe("a peer's fault is read by its type, then its socket code, before its message", () => {
    const BROKE = "The connection to the Soulseek peer broke";
    const SLOW = "The Soulseek peer took too long to answer";
    const OFFLINE = "The Soulseek peer is offline";
    const socketError = (code: string, message: string) => Object.assign(new Error(message), { code });

    it.each([
        ["timeout", SLOW],
        ["connection", BROKE],
        ["offline", OFFLINE],
    ] as const)("a %s fault says so whatever its message says, and cools the peer down", async (kind, reason) => {
        const { result, cooledDown, markUserFailed } = await runEarly(`kind-${kind}`, (d) =>
            d.stream.destroy(new PeerFaultError("nothing the message matches", kind)),
        );
        expect(result).toEqual({ success: false, error: reason });
        expect(cooledDown).toBe(true);
        expect(markUserFailed).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["ETIMEDOUT", SLOW],
        ["ECONNRESET", BROKE],
        ["ECONNREFUSED", BROKE],
        ["ECONNABORTED", BROKE],
        ["EPIPE", BROKE],
        ["EHOSTUNREACH", BROKE],
        ["ENETUNREACH", BROKE],
    ])("a %s socket error says so, and cools the peer down", async (code, reason) => {
        const { result, cooledDown } = await runEarly(`code-${code}`, (d) =>
            d.stream.destroy(socketError(code, `read ${code} 203.0.113.7:2234`)),
        );
        expect(result).toEqual({ success: false, error: reason });
        expect(cooledDown).toBe(true);
    });

    it("a socket code outranks what the message happens to say", async () => {
        const { result } = await runEarly("code-over-message", (d) =>
            d.events.emit("error", socketError("ETIMEDOUT", "Connection reset by the peer")),
        );
        expect(result).toEqual({ success: false, error: SLOW });
    });

    it("a peer fault met while the download was being set up names its kind, and cools the peer down", async () => {
        jest.spyOn(fs, "createWriteStream").mockImplementation(() => {
            throw new PeerFaultError("Could not connect to peer", "timeout");
        });
        const { result, cooledDown } = await runEarly("setup-timeout", () => {});
        expect(result).toEqual({ success: false, error: SLOW });
        expect(cooledDown).toBe(true);
    });
});

it("closes the download's own stream when its events report an error", async () => {
    const { download } = await runEarly("events-destroy", (d) => d.events.emit("error", new Error("peer went away")));
    expect(download.stream.destroyed).toBe(true);
});

describe("a finished download", () => {
    it("is reported only once the whole file is on disk, even when the peer's last byte lands while the file is opening", async () => {
        const { result, dest } = await runEarly("whole-file", sendWholeFile);
        const { dev, ino } = fs.statSync(dest);
        // `landed` names the file it wrote, so its caller can tell it from one put there since.
        expect(result).toEqual({ success: true, landed: { dev, ino } });
        expect(fs.statSync(dest).size).toBe(10);
    });

    it("leaves a file its caller keeps at the destination, and removes its own", async () => {
        const { result, dest, partLeft } = await runEarly("kept", sendWholeFile, { existing: "library", keep: async () => true });
        expect(result).toEqual({ success: true });
        expect(fs.readFileSync(dest, "utf8")).toBe("library");
        expect(partLeft).toBe(false);
    });

    it("replaces a file its caller does not keep", async () => {
        const { result, dest } = await runEarly("not-kept", sendWholeFile, { existing: "stray", keep: async () => false });
        expect(result).toMatchObject({ success: true, landed: expect.any(Object) });
        expect(fs.statSync(dest).size).toBe(10);
    });

    it("is dropped from the client's list", async () => {
        const { download, removeDownload } = await runEarly("dropped", sendWholeFile);
        expect(removeDownload).toHaveBeenCalledWith(download);
    });

    it("fails with the write error when the file cannot be written, though the peer sent every byte", async () => {
        const { result } = await runEarly("whole-unwritable", sendWholeFile, { folderAtDest: true });
        expect(result).toEqual({ success: false, error: "Write error: A folder is in the way of the file" });
    });
});

it("fails a download whose file cannot be written with the write error, and leaves the peer alone", async () => {
    // a folder where the file should go: the file system refuses to open it for writing
    const { result, markUserFailed, cooledDown } = await runEarly("unwritable", () => {}, { folderAtDest: true });
    expect(result).toEqual({ success: false, error: "Write error: A folder is in the way of the file" });
    // the fault is this machine's, not the peer's
    expect(markUserFailed).not.toHaveBeenCalled();
    expect(cooledDown).toBe(false);
});

describe("a download always settles", () => {
    it("after an error on its stream only once the client holds nothing more of it", async () => {
        const order: string[] = [];
        const { result } = await runEarly("error-released", (d) => {
            d.released = new Promise<void>((resolve) => setTimeout(() => {
                order.push("released");
                resolve();
            }, 300));
            d.stream.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        });
        order.push("answered");
        expect(result).toMatchObject({ success: false });
        expect(order).toEqual(["released", "answered"]);
    });

    it("with a failure when the work after its ending throws, and leaves nothing behind", async () => {
        // the timeout ends it, and noting the peer's failure throws
        const { result, leftBehind, download, removeDownload } = await runEarly("throws", () => {}, {
            timeout: 1,
            recordingFails: true,
        });
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
        expect(leftBehind).toBe(false);
        expect(removeDownload).toHaveBeenCalledWith(download);
        expect(download.stream.destroyed).toBe(true);
    });

    it("with a failure when noting a stream error's peer throws, and leaves nothing behind", async () => {
        const { result, leftBehind, download, removeDownload } = await runEarly(
            "stream-throws",
            (d) => d.stream.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
            { recordingFails: true }
        );
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
        expect(leftBehind).toBe(false);
        expect(removeDownload).toHaveBeenCalledWith(download);
    });

    it("with a failure when the file cannot be opened at all, and drops and closes the download", async () => {
        jest.spyOn(fs, "createWriteStream").mockImplementation(() => {
            throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
        });
        const { result, download, removeDownload } = await runEarly("no-file", () => {});
        expect(result).toEqual({ success: false, error: "The server has too many files open" });
        expect(removeDownload).toHaveBeenCalledWith(download);
        expect(download.stream.destroyed).toBe(true);
    });
});

describe("a finished download's size", () => {
    it("must equal what was transferred, else it fails and the file is removed", async () => {
        // the peer's count says 12 bytes arrived; 10 are on disk
        const { result, leftBehind } = await runEarly("short-file", (d) => {
            sendWholeFile(d);
            d.receivedBytes = 12n;
        });
        expect(result).toEqual({ success: false, error: expect.stringMatching(/10 bytes.*12/) });
        expect(leftBehind).toBe(false);
    });
});

describe("a download its client holds back for its turn to ask", () => {
    const turn = (d: DownloadWithToken, waiting: boolean) => {
        d.waitingForTurn = waiting;
        d.events.emit("turn", waiting);
    };

    it("is not timed out, and its peer is not cooled down, until its time after the turn has run out", async () => {
        const startedAt = Date.now();
        let askedAt = 0;
        const { result, markUserFailed } = await runEarly("held-then-asks", (d) => {
            setTimeout(() => {
                askedAt = Date.now();
                turn(d, false);
            }, 250);
        }, { timeout: 100, waitingForTurn: true });
        expect(result).toEqual({ success: false, error: "Download timed out" });
        expect(askedAt).toBeGreaterThan(0);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250 + 100 - 20);
        expect(markUserFailed).toHaveBeenCalledTimes(1);
    });

    it("keeps the time it spent asking before it was held back for a second turn", async () => {
        const startedAt = Date.now();
        const { result } = await runEarly("asks-held-asks", (d) => {
            setTimeout(() => turn(d, true), 250);
            setTimeout(() => turn(d, false), 400);
        }, { timeout: 300 });
        expect(result).toEqual({ success: false, error: "Download timed out" });
        const took = Date.now() - startedAt;
        // 50 ms of the 300 were left when it was held back: it ends near 450, not 700 as a full re-arm would
        expect(took).toBeGreaterThanOrEqual(400 + 50 - 20);
        expect(took).toBeLessThan(650);
    });

    it("ends at once, blaming no one, when it is let go of while it waits", async () => {
        const { result, markUserFailed, cooledDown } = await runEarly("held-then-let-go", (d) => {
            setTimeout(() => d.stream.destroy(), 150);
        }, { timeout: 50, waitingForTurn: true });
        expect(result).toEqual({
            success: false,
            error: "The Soulseek connection closed before the download finished",
        });
        expect(markUserFailed).not.toHaveBeenCalled();
        expect(cooledDown).toBe(false);
    });
});

it("does not cool the peer down when the timeout comes after the peer sent everything", async () => {
    // the peer's last byte is in and the stream ended; only the file is slow to finish
    const { result, markUserFailed, cooledDown } = await runEarly("slow-flush", (d) => d.stream.end(), { timeout: 1 });
    expect(result).toEqual({ success: false, error: "Download timed out" });
    expect(markUserFailed).not.toHaveBeenCalled();
    expect(cooledDown).toBe(false);
});

describe("a disk that is full or read-only", () => {
    /** The file system refuses the write with `code`, as it does when the disk is full. */
    function failWritesWith(code: string) {
        const real = fs.createWriteStream.bind(fs);
        jest.spyOn(fs, "createWriteStream").mockImplementation(((...args: Parameters<typeof fs.createWriteStream>) => {
            const file = real(...args);
            queueMicrotask(() => file.destroy(Object.assign(new Error(`${code}: write failed`), { code })));
            return file;
        }) as typeof fs.createWriteStream);
    }

    it.each(["ENOSPC", "EROFS", "EDQUOT"])("%s marks the failure as the disk's, with a plain reason", async (code) => {
        failWritesWith(code);
        const { result, markUserFailed } = await runEarly(`disk-${code}`, () => {});
        expect(result).toEqual({ success: false, error: `Write error: ${DISK_REASON[code]}`, diskFault: true });
        expect(markUserFailed).not.toHaveBeenCalled();
    });

    it("a refused folder is not a disk fault", async () => {
        const { result } = await runEarly("not-disk", () => {}, { folderAtDest: true });
        expect(result.diskFault).toBeUndefined();
    });

    const match = (username: string) => ({ username, filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 });
    const diskFull = { success: false, error: "Write error: ENOSPC: write failed", diskFault: true };

    it("stops downloadBestMatch at the first one and reports the disk error", async () => {
        const service = soulseekService as any;
        const track = jest.spyOn(service, "downloadTrack").mockResolvedValue(diskFull);
        const result = await service.downloadBestMatch("artist", "title", "album", [match("a"), match("b"), match("c")], dir);
        expect(track).toHaveBeenCalledTimes(1);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/disk.*ENOSPC/i);
    });

    it("still tries the next peer after an ordinary failure", async () => {
        const service = soulseekService as any;
        const track = jest
            .spyOn(service, "downloadTrack")
            .mockResolvedValueOnce({ success: false, error: "read ECONNRESET" })
            .mockResolvedValueOnce({ success: true });
        const result = await service.downloadBestMatch("artist", "title", "album", [match("a"), match("b")], dir);
        expect(track).toHaveBeenCalledTimes(2);
        expect(result.success).toBe(true);
    });
});

it("fails a download that sat unfinished past its limit at once, with a stuck-download reason", async () => {
    expectLog("error");
    const { SlskClient } = await import("../../lib/soulseek/p2p-client");
    const real = new SlskClient();
    real.peers.set("stuck", { username: "stuck", conn: { destroyed: false }, send: jest.fn(), destroy: jest.fn() } as any);
    const service = soulseekService as any;
    service.client = real;
    jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
    jest.spyOn(service, "markUserFailed").mockResolvedValue(undefined);
    const waiting = service.downloadTrack(
        { username: "stuck", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
        path.join(dir, "stuck.flac"),
    ) as Promise<{ success: boolean; error?: string }>;
    while (real.downloads.length === 0 || real.downloads[0].stream.listenerCount("error") < 2) await tick();
    (real.downloads[0] as any).startedAt = Date.now() - 6 * 60 * 1000;

    (real as any).cleanupStuckDownloads();

    await expect(waiting).resolves.toEqual({ success: false, error: expect.stringMatching(/stuck download/i) });
    expect(real.downloads).toHaveLength(0);
    real.destroy();
});

it("keeps a denial that lands before the service listens, and fails the download with its reason", async () => {
    expectLog("error");
    const { SlskClient } = await import("../../lib/soulseek/p2p-client");
    const real = new SlskClient();
    const peer = { username: "denier", conn: { destroyed: false }, send: jest.fn(), destroy: jest.fn() };
    real.peers.set("denier", peer as any);
    const service = soulseekService as any;
    service.client = {
        download: async (username: string, filename: string) => {
            const download = await real.download(username, filename);
            // the peer refuses, and the stream's error fires before downloadTrack has attached its listener
            real.peerMessages.emit("message", { kind: "uploadDenied", filename, reason: "Banned" }, peer as any);
            await tick();
            return download;
        },
        removeDownload: (d: any) => real.removeDownload(d),
    };
    jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
    const markUserFailed = jest.spyOn(service, "markUserFailed").mockResolvedValue(undefined);
    const categorize = jest.spyOn(service, "categorizeError");

    try {
        const result = await service.downloadTrack(
            { username: "denier", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
            path.join(dir, "denied.flac"),
        );
        expect(result).toEqual({ success: false, error: "Upload denied: Banned" });
        expect(categorize).toHaveBeenCalledTimes(1);
        expect((categorize.mock.calls[0][0] as Error).message).toBe("Upload denied: Banned");
        expect(real.downloads).toHaveLength(0);
        // the file the write stream was opening is gone too, however early the denial was replayed
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(fs.existsSync(path.join(dir, "denied.flac"))).toBe(false);
        // sorted like a live error: a denial is an unknown failure, which cools the peer down
        expect(categorize.mock.results[0].value).toEqual({ type: "unknown", skipUser: true });
        expect(markUserFailed).toHaveBeenCalledWith("denier");
    } finally {
        real.destroy();
    }
});

describe("a download is written beside its destination and moved in once whole", () => {
    it("writes to a .part file of its own, then leaves only the finished file", async () => {
        const created: string[] = [];
        const real = fs.createWriteStream.bind(fs);
        jest.spyOn(fs, "createWriteStream").mockImplementation(((p: any, ...rest: any[]) => {
            created.push(String(p));
            return (real as any)(p, ...rest);
        }) as typeof fs.createWriteStream);
        const { result, dest, partLeft } = await runEarly("part-ok", sendWholeFile);
        expect(result).toMatchObject({ success: true });
        expect(created).toHaveLength(1);
        expect(path.dirname(created[0])).toBe(path.dirname(dest));
        expect(path.basename(created[0])).toMatch(HIDDEN_PART);
        expect(fs.statSync(dest).size).toBe(10);
        expect(partLeft).toBe(false);
    });

    it("gives each try its own name, so two downloads to one destination never share a partial file", async () => {
        const created: string[] = [];
        const real = fs.createWriteStream.bind(fs);
        jest.spyOn(fs, "createWriteStream").mockImplementation(((p: any, ...rest: any[]) => {
            created.push(String(p));
            return (real as any)(p, ...rest);
        }) as typeof fs.createWriteStream);
        await runEarly("part-twice", sendWholeFile);
        await runEarly("part-twice", sendWholeFile);
        expect(created).toHaveLength(2);
        expect(created[0]).not.toBe(created[1]);
    });

    it("replaces a file already at the destination when the new one is whole, and says it did", async () => {
        const { result, dest } = await runEarly("part-replace", sendWholeFile, { existing: "old" });
        expect(result).toMatchObject({ success: true, replaced: true });
        expect(fs.statSync(dest).size).toBe(10);
    });

    it("says it replaced nothing when no file was at the destination", async () => {
        const { result } = await runEarly("part-fresh", sendWholeFile);
        expect(result.success).toBe(true);
        expect(result.replaced).toBeUndefined();
    });

    it.each([
        ["timeout", () => {}, { timeout: 1 }],
        ["stream-error", (d: DownloadWithToken) => d.stream.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), {}],
        [
            "size-mismatch",
            (d: DownloadWithToken) => {
                sendWholeFile(d);
                d.receivedBytes = 12n;
            },
            {},
        ],
    ])("never touches a good file already at the destination when the try fails (%s)", async (label, onPipe, options) => {
        const { result, dest, partLeft } = await runEarly(`part-keep-${label}`, onPipe, {
            ...options,
            existing: "old",
        });
        expect(result.success).toBe(false);
        expect(fs.readFileSync(dest, "utf8")).toBe("old");
        expect(partLeft).toBe(false);
    });

    it("fails, and leaves the destination alone, when the finished file cannot be moved in", async () => {
        // a folder where the file belongs: nothing can be renamed over it
        const service = soulseekService as any;
        const dest = path.join(dir, "part-blocked.flac");
        fs.mkdirSync(dest);
        expectLog("error");
        const download = makeDownload();
        const pipe = download.stream.pipe.bind(download.stream);
        (download.stream as any).pipe = (to: any) => {
            const piped = pipe(to);
            queueMicrotask(() => sendWholeFile(download));
            return piped;
        };
        service.client = { download: async () => download, removeDownload: jest.fn() };
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        const markUserFailed = jest.spyOn(service, "markUserFailed").mockResolvedValue(undefined);
        const result = await service.downloadTrack(
            { username: "part-blocked", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
            dest,
        );
        expect(result.success).toBe(false);
        expect(fs.statSync(dest).isDirectory()).toBe(true);
        expect(partsBeside(dest)).toEqual([]);
        // this machine's folder is in the way, not the peer's fault
        expect(markUserFailed).not.toHaveBeenCalled();
    });
});

describe("a finished file that cannot be moved in because of this machine", () => {
    it.each(["ENOSPC", "EROFS", "EDQUOT"])("%s is a disk fault and leaves no .part", async (code) => {
        jest.spyOn(fs.promises, "rename").mockRejectedValue(
            Object.assign(new Error(`${code}: no room`), { code }),
        );
        expectLog("error");
        const { result, partLeft, markUserFailed } = await runEarly(`rename-${code}`, sendWholeFile);
        expect(result).toEqual({
            success: false,
            error: `Cannot move the download into place: ${DISK_REASON[code]}`,
            diskFault: true,
        });
        expect(partLeft).toBe(false);
        expect(markUserFailed).not.toHaveBeenCalled();
    });
});

describe("a stop that comes after the last stop check", () => {
    const CANCELLED = { success: false, error: "Cancelled" };
    const stopDuring = (name: "lstat" | "rename", controller: AbortController) => {
        const real = fs.promises[name].bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
        jest.spyOn(fs.promises, name).mockImplementation((async (...args: unknown[]) => {
            controller.abort();
            return real(...args);
        }) as never);
    };

    it("during the keep read leaves no file at the destination and no partial file", async () => {
        const controller = new AbortController();
        const { result, leftBehind } = await runEarly("stop-keep", sendWholeFile, {
            signal: controller.signal,
            keep: async () => { controller.abort(); return false; },
        });
        expect(result).toEqual(CANCELLED);
        expect(leftBehind).toBe(false);
    });

    it("during the keep read is cancelled even when the file there is kept, and that file stays", async () => {
        const controller = new AbortController();
        const { result, dest, partLeft } = await runEarly("stop-keep-kept", sendWholeFile, {
            signal: controller.signal,
            existing: "library",
            keep: async () => { controller.abort(); return true; },
        });
        expect(result).toEqual(CANCELLED);
        expect(fs.readFileSync(dest, "utf8")).toBe("library");
        expect(partLeft).toBe(false);
    });

    it("during the destination read never touches a file already there", async () => {
        const controller = new AbortController();
        stopDuring("lstat", controller);
        const { result, dest, partLeft } = await runEarly("stop-lstat", sendWholeFile, {
            signal: controller.signal,
            existing: "old",
        });
        expect(result).toEqual(CANCELLED);
        expect(fs.readFileSync(dest, "utf8")).toBe("old");
        expect(partLeft).toBe(false);
    });

    it("during the move removes the file moved in where none was, and is cancelled", async () => {
        const controller = new AbortController();
        stopDuring("rename", controller);
        const { result, leftBehind } = await runEarly("stop-rename", sendWholeFile, { signal: controller.signal });
        expect(result).toEqual(CANCELLED);
        expect(leftBehind).toBe(false);
    });

    it("during the move keeps the file that replaced one, and says it replaced", async () => {
        const controller = new AbortController();
        stopDuring("rename", controller);
        const { result, dest } = await runEarly("stop-rename-replace", sendWholeFile, {
            signal: controller.signal,
            existing: "old",
        });
        expect(result).toMatchObject({ success: true, replaced: true });
        expect(fs.statSync(dest).size).toBe(10);
    });

    it("during the move is cancelled when the moved-in file cannot be removed", async () => {
        const controller = new AbortController();
        stopDuring("rename", controller);
        const rm = jest.spyOn(fs.promises, "rm").mockRejectedValue(new Error("EPERM"));
        const { result, dest } = await runEarly("stop-rename-stuck", sendWholeFile, { signal: controller.signal });
        expect(result).toEqual(CANCELLED);
        expect(rm).toHaveBeenCalledWith(dest, { force: true });
    });

    it("records no peer failure", async () => {
        const controller = new AbortController();
        stopDuring("rename", controller);
        const { markUserFailed } = await runEarly("stop-rename-peer", sendWholeFile, { signal: controller.signal });
        expect(markUserFailed).not.toHaveBeenCalled();
    });

    it("during the move of a playlist import's song leaves no file in the import's folder", async () => {
        const service = soulseekService as any;
        const controller = new AbortController();
        const folder = fs.mkdtempSync(path.join(dir, "import-"));
        const hit = { username: "batch-peer", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "FLAC", score: 90 };
        jest.spyOn(service, "sweepStalePartFiles").mockResolvedValue(undefined);
        jest.spyOn(service, "searchTrack").mockResolvedValue({ found: true, bestMatch: hit, allMatches: [hit] });
        stopDuring("rename", controller);
        const download = makeDownload();
        const pipe = download.stream.pipe.bind(download.stream);
        (download.stream as any).pipe = (to: any) => {
            const piped = pipe(to);
            queueMicrotask(() => sendWholeFile(download));
            return piped;
        };
        service.client = { download: async () => download, removeDownload: jest.fn() };
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        jest.spyOn(service, "markUserFailed").mockResolvedValue(undefined);

        const result = await service.searchAndDownloadBatch(
            [{ artist: "Batch Artist", title: "t", album: "b" }], folder, controller.signal, 1);
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(result.successful).toBe(0);
        const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
        expect(files).toEqual([]);
    });
});

describe("a name too long for the file system", () => {
    it("is this machine's fault: the peer is not cooled down", async () => {
        jest.spyOn(fs, "createWriteStream").mockImplementation(() => {
            throw Object.assign(new Error("ENAMETOOLONG: name too long"), { code: "ENAMETOOLONG" });
        });
        const { result, markUserFailed, cooledDown } = await runEarly("toolong", () => {});
        expect(result.success).toBe(false);
        expect(markUserFailed).not.toHaveBeenCalled();
        expect(cooledDown).toBe(false);
    });
});

describe("the active download count", () => {
    const active = () => (soulseekService as any).activeDownloads as number;
    const match = { username: "cooling", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 };

    it("is released exactly once when the download finishes and the work after it throws", async () => {
        const start = active();
        jest.spyOn(soulseekDownloadsTotal, "inc").mockImplementation(() => {
            throw new Error("metrics down");
        });
        await runEarly("count-metrics", sendWholeFile);
        expect(active()).toBe(start);
    });

    it("is released exactly once for a timeout", async () => {
        const start = active();
        await runEarly("count-timeout", () => {}, { timeout: 1 });
        expect(active()).toBe(start);
    });

    it("is released exactly once for a peer in cooldown", async () => {
        const start = active();
        const service = soulseekService as any;
        service.client = { download: jest.fn(), removeDownload: jest.fn() };
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        service.userConnectionCooldowns.set("cooling", Date.now() + 60_000);
        expect(await service.downloadTrack(match, path.join(dir, "cool.flac"))).toEqual({
            success: false,
            error: "User in cooldown",
        });
        expect(active()).toBe(start);
    });

    it("is released exactly once for a folder that cannot be made", async () => {
        const start = active();
        const service = soulseekService as any;
        service.client = { download: jest.fn(), removeDownload: jest.fn() };
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        jest.spyOn(fs.promises, "mkdir").mockRejectedValue(Object.assign(new Error("EACCES: nope"), { code: "EACCES" }));
        expectLog("error");
        const result = await service.downloadTrack({ ...match, username: "other" }, path.join(dir, "x", "y.flac"));
        expect(result.success).toBe(false);
        expect(active()).toBe(start);
    });
});

describe("the peer is cooled down before the failure is written to the database", () => {
    it("so a database that fails still leaves the peer cooled down", async () => {
        const { cooledDown } = await runEarly("cool-first", (d) => d.stream.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), {
            recordingFails: true,
        });
        expect(cooledDown).toBe(true);
    });
});

describe("a fault on this machine while setting a download up", () => {
    it.each([
        ["EMFILE", "The server has too many files open"],
        ["ENFILE", "The server has too many files open"],
        ["EACCES", "Kima is not allowed to write the file"],
    ])("%s does not cool the peer down, and says so plainly", async (code, reason) => {
        jest.spyOn(fs, "createWriteStream").mockImplementation(() => {
            throw Object.assign(new Error(`${code}: local fault, open '/music/a.flac'`), { code });
        });
        const { result, markUserFailed, cooledDown } = await runEarly(`setup-${code}`, () => {});
        expect(result).toEqual({ success: false, error: reason });
        expect(markUserFailed).not.toHaveBeenCalled();
        expect(cooledDown).toBe(false);
    });

    it("an unknown setup error still cools the peer down", async () => {
        jest.spyOn(fs, "createWriteStream").mockImplementation(() => {
            throw new Error("something odd");
        });
        const { result, cooledDown } = await runEarly("setup-odd", () => {});
        expect(cooledDown).toBe(true);
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
    });

    it("a peer that cannot be reached is named plainly, with no address", async () => {
        jest.spyOn(fs, "createWriteStream").mockImplementation(() => {
            throw new PeerFaultError("203.0.113.7:2234 is not there", "offline");
        });
        const { result } = await runEarly("setup-offline", () => {});
        expect(result).toEqual({ success: false, error: "The Soulseek peer is offline" });
    });

    it.each(["ENOSPC", "EROFS", "EDQUOT"])("%s is a disk fault", async (code) => {
        jest.spyOn(fs, "createWriteStream").mockImplementation(() => {
            throw Object.assign(new Error(`${code}: local fault`), { code });
        });
        const { result } = await runEarly(`setup-disk-${code}`, () => {});
        expect(result).toEqual({ success: false, error: DISK_REASON[code], diskFault: true });
    });
});

describe("a destination folder that cannot be made", () => {
    const match = { username: "mk", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 };

    function refuseFolder(code: string, message: string) {
        const service = soulseekService as any;
        service.client = { download: jest.fn(), removeDownload: jest.fn() };
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        jest.spyOn(fs.promises, "mkdir").mockRejectedValue(Object.assign(new Error(message), { code }));
        expectLog("error");
        return service.downloadTrack(match, path.join(dir, "nofolder", "a.flac"));
    }

    it.each(["ENOSPC", "EROFS", "EDQUOT"])("%s is a disk fault", async (code) => {
        expect(await refuseFolder(code, `${code}: no room`)).toEqual({
            success: false,
            error: `Cannot create destination directory: ${DISK_REASON[code]}`,
            diskFault: true,
        });
    });

    it("another failure to make it is not a disk fault", async () => {
        const result = await refuseFolder("EACCES", "EACCES: no");
        expect(result.diskFault).toBeUndefined();
    });
});

describe("an album search on a full disk", () => {
    const file = (user: string, n: number) => ({
        filename: `${user}\\album\\${String(n).padStart(2, "0")} - song ${n}.flac`,
        size: 10n,
        attrs: new Map(),
    });
    const responses = ["u1", "u2"].map((user) => ({
        username: user,
        slotsFree: true,
        files: [1, 2, 3, 4, 5].map((n) => file(user, n)),
    }));
    const tracks = [1, 2, 3, 4, 5].map((n) => ({ title: `song ${n}`, position: n }));

    it("stops at the first disk fault: no more tracks, no other group, no per-track fallback", async () => {
        const service = soulseekService as any;
        // the test double starts everything at once; the real queue starts the rest as earlier ones end
        let chain: Promise<unknown> = Promise.resolve();
        jest.spyOn(PQueue.prototype, "add").mockImplementation((function (this: unknown, fn: () => Promise<unknown>) {
            // the limit shared by every album is nested inside a song's task, so it must not wait behind it
            if (this === service.transferSlots) return fn();
            const run = chain.then(fn);
            chain = run.then(() => undefined, () => undefined);
            return run;
        }) as any);
        jest.spyOn(service, "rateLimitedSearch").mockResolvedValue(responses);
        jest.spyOn(service, "blockedUsersAmong").mockResolvedValue(new Set());
        const track = jest
            .spyOn(service, "downloadTrack")
            .mockResolvedValue({ success: false, error: "Write error: ENOSPC: write failed", diskFault: true });
        const batch = jest
            .spyOn(service, "searchAndDownloadBatch")
            .mockResolvedValue({ successful: 0, failed: 0, files: [], errors: [] });
        const result = await service.searchAndDownloadAlbum("artist", "album", tracks, dir);
        const users = new Set(track.mock.calls.map((c: any[]) => c[0].username));
        expect(users.size).toBe(1);
        expect(track).toHaveBeenCalledTimes(1);
        expect(batch).not.toHaveBeenCalled();
        expect(result.successful).toBe(0);
        expect(result.failed).toBe(5);
        expect(result.errors.join(" ")).toMatch(/disk.*ENOSPC/i);
    });
});

describe("stale partial files under the downloads folder", () => {
    const service = () => soulseekService as any;
    const hoursAgo = (file: string, hours: number) => {
        const when = new Date(Date.now() - hours * 3600_000);
        fs.utimesSync(file, when, when);
    };

    // Each test sweeps a music folder of its own: a folder is swept once an hour, so a shared one would be skipped.
    const musicRoot = () => fs.mkdtempSync(path.join(dir, "music-"));
    const OLD_PART = ".11111111-1111-1111-1111-111111111111.part";

    function seed(root: string) {
        const album = path.join(root, "Singles", "Artist", "Album");
        fs.mkdirSync(album, { recursive: true });
        const old = path.join(album, OLD_PART);
        const fresh = path.join(album, ".22222222-2222-2222-2222-222222222222.part");
        const song = path.join(album, "c.flac");
        const oldSong = path.join(album, "d.flac");
        // files of someone else's that merely end in .part, one of them hidden too
        const foreign = path.join(album, "notes.part");
        const foreignHidden = path.join(album, ".notes.part");
        // the name earlier versions gave their partial files, beside the file's own name
        const legacy = path.join(album, "a.flac.44444444-4444-4444-4444-444444444444.part");
        for (const f of [old, fresh, song, oldSong, foreign, foreignHidden, legacy]) fs.writeFileSync(f, "x");
        for (const f of [old, oldSong, foreign, foreignHidden, legacy]) hoursAgo(f, 2);
        return { album, old, fresh, song, oldSong, foreign, foreignHidden, legacy };
    }

    it("removes the hidden partial files it wrote that are older than an hour, and nothing else", async () => {
        const root = musicRoot();
        const { old, fresh, song, oldSong, foreign, foreignHidden, legacy } = seed(root);
        await service().sweepStalePartFiles(root);
        expect(fs.existsSync(old)).toBe(false);
        expect(fs.existsSync(fresh)).toBe(true);
        expect(fs.existsSync(song)).toBe(true);
        expect(fs.existsSync(oldSong)).toBe(true);
        expect(fs.existsSync(foreign)).toBe(true);
        expect(fs.existsSync(foreignHidden)).toBe(true);
        expect(fs.existsSync(legacy)).toBe(true);
    });

    it("removes every partial file it wrote in one folder, fresh ones too, and nothing else", async () => {
        const { album, old, fresh, song, oldSong, foreign, foreignHidden, legacy } = seed(musicRoot());
        const linked = path.join(album, ".55555555-5555-5555-5555-555555555555.part");
        fs.symlinkSync(song, linked);

        await service().removePartFilesIn(album);

        expect([old, fresh].map((f) => fs.existsSync(f))).toEqual([false, false]);
        expect([song, oldSong, foreign, foreignHidden, legacy, linked].every((f) => fs.existsSync(f))).toBe(true);
        await expect(service().removePartFilesIn(path.join(dir, "nowhere"))).resolves.toBeUndefined();
    });

    it("given a time, keeps the partial files written since: a download running now is not cleared", async () => {
        const { album, old, fresh } = seed(musicRoot());

        await service().removePartFilesIn(album, new Date(Date.now() - 3_600_000));

        expect([old, fresh].map((f) => fs.existsSync(f))).toEqual([false, true]);
    });

    it("carries on when the folder is missing or cannot be read", async () => {
        await expect(service().sweepStalePartFiles(path.join(dir, "nowhere"))).resolves.toBeUndefined();
        const root = musicRoot();
        const { old } = seed(root);
        jest.spyOn(fs.promises, "readdir").mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }));
        await expect(service().sweepStalePartFiles(root)).resolves.toBeUndefined();
        expect(fs.existsSync(old)).toBe(true);
    });

    it("carries on past a file that cannot be removed", async () => {
        const root = musicRoot();
        const { album, old } = seed(root);
        const second = path.join(album, ".33333333-3333-3333-3333-333333333333.part");
        fs.writeFileSync(second, "x");
        hoursAgo(second, 3);
        const rm = fs.promises.rm.bind(fs.promises);
        jest.spyOn(fs.promises, "rm").mockImplementation(((p: any, ...rest: any[]) =>
            String(p) === old ? Promise.reject(new Error("EBUSY")) : (rm as any)(p, ...rest)) as any);
        await service().sweepStalePartFiles(root);
        expect(fs.existsSync(old)).toBe(true);
        expect(fs.existsSync(second)).toBe(false);
    });

    it("walks a music folder at most once an hour", async () => {
        const root = musicRoot();
        const { album, old } = seed(root);
        await service().sweepStalePartFiles(root);
        expect(fs.existsSync(old)).toBe(false);

        // another stale file, and a second search (or the album's per-track fallback) an instant later
        const later = path.join(album, ".55555555-5555-5555-5555-555555555555.part");
        fs.writeFileSync(later, "x");
        hoursAgo(later, 2);
        await service().sweepStalePartFiles(root);
        expect(fs.existsSync(later)).toBe(true);

        // an hour on, it walks again
        const now = Date.now();
        jest.spyOn(Date, "now").mockReturnValue(now + 61 * 60_000);
        await service().sweepStalePartFiles(root);
        expect(fs.existsSync(later)).toBe(false);
    });

    it("lets each music folder be swept on its own", async () => {
        const [a, b] = [musicRoot(), musicRoot()];
        await service().sweepStalePartFiles(a);
        const { old } = seed(b);
        await service().sweepStalePartFiles(b);
        expect(fs.existsSync(old)).toBe(false);
    });

    it("runs when an album search starts", async () => {
        const sweep = jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
        jest.spyOn(service(), "rateLimitedSearch").mockResolvedValue([]);
        jest.spyOn(service(), "searchAndDownloadBatch").mockResolvedValue({ successful: 0, failed: 0, files: [], errors: [] });
        await service().searchAndDownloadAlbum("artist", "album", [{ title: "song", position: 1 }], dir);
        expect(sweep).toHaveBeenCalledWith(dir);
    });

    it("runs when a batch of tracks starts", async () => {
        const sweep = jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
        jest.spyOn(service(), "searchTrack").mockResolvedValue({ found: false, bestMatch: null, allMatches: [] });
        await service().searchAndDownloadBatch([{ artist: "a", title: "t", album: "b" }], dir);
        expect(sweep).toHaveBeenCalledWith(dir);
    });
});

describe("an album search and its abort listener", () => {
    it("takes the listener off the signal when each group ends", async () => {
        const service = soulseekService as any;
        const file = (n: number) => ({ filename: `u1\\album\\0${n} - song ${n}.flac`, size: 10n, attrs: new Map() });
        jest.spyOn(service, "sweepStalePartFiles").mockResolvedValue(undefined);
        jest.spyOn(service, "rateLimitedSearch").mockResolvedValue([
            { username: "u1", slotsFree: true, files: [1, 2].map(file) },
        ]);
        jest.spyOn(service, "blockedUsersAmong").mockResolvedValue(new Set());
        jest.spyOn(service, "downloadTrack").mockResolvedValue({ success: true });
        const signal = new AbortController().signal;
        const added: unknown[] = [];
        const removed: unknown[] = [];
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);
        jest.spyOn(signal, "addEventListener").mockImplementation(((t: string, fn: unknown, o?: unknown) => {
            if (t === "abort") added.push(fn);
            return (add as any)(t, fn, o);
        }) as any);
        jest.spyOn(signal, "removeEventListener").mockImplementation(((t: string, fn: unknown, o?: unknown) => {
            if (t === "abort") removed.push(fn);
            return (remove as any)(t, fn, o);
        }) as any);
        const result = await service.searchAndDownloadAlbum(
            "artist",
            "album",
            [1, 2].map((n) => ({ title: `song ${n}`, position: n })),
            dir,
            signal,
        );
        expect(result.successful).toBe(2);
        expect(added.length).toBeGreaterThan(0);
        for (const fn of added) expect(removed).toContain(fn);
    });
});

/** Adds an `abort` listener spy to `signal`, recording what is added and what is taken off. */
function watchAbortListeners(signal: AbortSignal) {
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    jest.spyOn(signal, "addEventListener").mockImplementation(((t: string, fn: unknown, o?: unknown) => {
        if (t === "abort") added.push(fn);
        return (add as any)(t, fn, o);
    }) as any);
    jest.spyOn(signal, "removeEventListener").mockImplementation(((t: string, fn: unknown, o?: unknown) => {
        if (t === "abort") removed.push(fn);
        return (remove as any)(t, fn, o);
    }) as any);
    return { added, removed };
}

describe("abort listeners on a batch of tracks", () => {
    const service = () => soulseekService as any;

    it("all come off the signal when the batch is done", async () => {
        jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
        jest.spyOn(service(), "searchTrack").mockResolvedValue({ found: false, bestMatch: null, allMatches: [] });
        const signal = new AbortController().signal;
        const { added, removed } = watchAbortListeners(signal);
        await service().searchAndDownloadBatch([{ artist: "a", title: "t", album: "b" }], dir, signal, 2);
        expect(added.length).toBeGreaterThan(0);
        expect(removed).toEqual(expect.arrayContaining(added));
    });
});

describe("a batch of tracks says what became of each", () => {
    const service = () => soulseekService as any;
    const track = (title: string) => ({ artist: "X", title, album: "b" });
    const hit = { username: "u", filename: "f.flac", fullPath: "u\\f.flac", size: 10, quality: "FLAC", score: 90 };
    const found = { found: true, bestMatch: hit, allMatches: [hit] };

    beforeEach(() => {
        jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
    });

    it("keeps one outcome per input track, in input order, though they finish out of order", async () => {
        const titles = ["Intro", "Intro (Reprise)", "Outro"];
        jest.spyOn(service(), "searchTrack").mockImplementation((async (_a: string, title: string) =>
            title === "Outro" ? { found: false, bestMatch: null, allMatches: [] } : found) as any);
        jest.spyOn(service(), "downloadWithRetry").mockImplementation((async (_a: string, title: string) => {
            if (title === "Intro") await new Promise((resolve) => setTimeout(resolve, 20));
            return title === "Intro" ? { success: true, filePath: "/m/intro.flac" } : { success: false, error: "peer gone" };
        }) as any);

        const result = await service().searchAndDownloadBatch(titles.map(track), dir, undefined, 3);

        expect(result.outcomes).toEqual([
            { downloaded: true },
            { downloaded: false, error: "peer gone" },
            { downloaded: false, error: "No match found on Soulseek" },
        ]);
        expect([result.successful, result.failed]).toEqual([1, 2]);
        expect(result.errors).toEqual(expect.arrayContaining([
            "X - Intro (Reprise): peer gone",
            "X - Outro: No match found on Soulseek",
        ]));
    });

    it("counts a download whose task was rejected as not downloaded, for that track alone", async () => {
        jest.spyOn(service(), "searchTrack").mockResolvedValue(found);
        jest.spyOn(service(), "downloadWithRetry").mockImplementation((async (_a: string, title: string) => {
            if (title === "Two") throw new Error("queue task threw");
            return { success: true, filePath: "/m/one.flac" };
        }) as any);

        const result = await service().searchAndDownloadBatch([track("One"), track("Two")], dir, undefined, 2);

        expect(result.outcomes[0]).toEqual({ downloaded: true });
        expect(result.outcomes[1]).toEqual({ downloaded: false, error: expect.stringContaining("queue task threw") });
        expect(result.errors).toEqual([expect.stringContaining("queue task threw")]);
    });

    it("counts none as downloaded, and returns, when a stop aborts the searches of more tracks than run at once", async () => {
        const controller = new AbortController();
        jest.spyOn(service(), "searchTrack").mockImplementation((() => {
            setTimeout(() => controller.abort(), 5);
            return new Promise(() => {});
        }) as any);

        const result = await service().searchAndDownloadBatch(
            ["One", "Two", "Three", "Four", "Five"].map(track), dir, controller.signal, 2);

        expect(result.outcomes.map((o: { downloaded: boolean }) => o.downloaded)).toEqual([false, false, false, false, false]);
        expect(result.successful).toBe(0);
        expect(result.errors.every((e: string) => e.startsWith("Search rejected"))).toBe(true);
    });

    it("keeps a stopped track not downloaded though its download lands after the batch returned", async () => {
        const controller = new AbortController();
        jest.spyOn(service(), "searchTrack").mockResolvedValue(found);
        let land: (r: unknown) => void = () => {};
        jest.spyOn(service(), "downloadWithRetry").mockImplementation((() => {
            setTimeout(() => controller.abort(), 5);
            return new Promise((resolve) => { land = resolve; });
        }) as any);

        const result = await service().searchAndDownloadBatch([track("One")], dir, controller.signal, 2);
        land({ success: true, filePath: "/m/one.flac" });
        await new Promise((resolve) => setImmediate(resolve));

        expect(result.outcomes).toEqual([{ downloaded: false, error: expect.stringContaining("Download rejected") }]);
        expect(result.successful).toBe(0);
        expect(result.files).toEqual([]);
        expect(result.errors).toHaveLength(1);
    });

    it("counts none as downloaded when the stop came before it began", async () => {
        const controller = new AbortController();
        controller.abort();

        const result = await service().searchAndDownloadBatch([track("One")], dir, controller.signal, 2);

        expect(result.outcomes).toEqual([{ downloaded: false, error: "Not attempted" }]);
    });
});

describe("an album search with groups to try", () => {
    const service = () => soulseekService as any;
    const file = (user: string, n: number, title: string) => ({
        filename: `${user}\\album\\0${n} - ${title}.flac`,
        size: 10n,
        attrs: new Map(),
    });
    const respond = (titles: string[]) =>
        ["u1", "u2"].map((user) => ({
            username: user,
            slotsFree: true,
            files: titles.map((t, i) => file(user, i + 1, t)),
        }));

    function setUp(titles: string[]) {
        jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
        jest.spyOn(service(), "rateLimitedSearch").mockResolvedValue(respond(titles));
        jest.spyOn(service(), "blockedUsersAmong").mockResolvedValue(new Set());
        // no fallback walk to the network
        jest.spyOn(service(), "searchAndDownloadBatch").mockResolvedValue({ successful: 0, failed: 0, files: [], errors: [] });
    }

    describe("falls back to a search per song", () => {
        const wanted = [{ title: "one", position: 1 }, { title: "two", position: 2 }];
        const perSong = [
            { artist: "artist", title: "one", album: "album" },
            { artist: "artist", title: "two", album: "album" },
        ];
        const fellBack = async () => {
            const signal = new AbortController().signal;
            const batch = jest.spyOn(service(), "searchAndDownloadBatch");
            const watch = jest.fn();
            await service().searchAndDownloadAlbum("artist", "album", wanted, dir, signal, watch);
            expect(batch).toHaveBeenCalledTimes(1);
            expect(batch).toHaveBeenCalledWith(perSong, dir, signal, SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT, watch);
        };

        it("when the search finds no audio", async () => {
            setUp(["one", "two"]);
            jest.spyOn(service(), "rateLimitedSearch").mockResolvedValue([]);
            await fellBack();
        });

        it("when the search fails", async () => {
            setUp(["one", "two"]);
            jest.spyOn(service(), "rateLimitedSearch").mockRejectedValue(new Error("search broke"));
            await fellBack();
        });

        it("when no folder holds enough of the files", async () => {
            setUp(["one", "two"]);
            jest.spyOn(service(), "rateLimitedSearch").mockResolvedValue([
                { username: "u1", slotsFree: true, files: [file("u1", 1, "one")] },
                { username: "u2", slotsFree: true, files: [file("u2", 2, "two")] },
            ]);
            await fellBack();
        });

        it("when the best folder matches too few of the songs", async () => {
            setUp(["zzz", "yyy"]);
            await fellBack();
        });
    });

    it("gives two songs of one title names of their own, so both land and each is listed once", async () => {
        setUp(["Intro", "Intro"]);
        const track = jest.spyOn(service(), "downloadTrack").mockResolvedValue({ success: true });
        const result = await service().searchAndDownloadAlbum(
            "artist",
            "album",
            [{ title: "Intro", position: 1 }, { title: "Intro", position: 2 }],
            dir,
        );
        const names = track.mock.calls.map((c: any[]) => path.basename(c[1]));
        expect(names.sort()).toEqual(["Intro (2).flac", "Intro.flac"]);
        expect(result.successful).toBe(2);
        expect(result.files.map((f: string) => path.basename(f)).sort()).toEqual(["Intro (2).flac", "Intro.flac"]);
        expect(new Set(result.files).size).toBe(2);
    });

    it("leaves out of its files a song written over a file already there, so cleanup never removes it", async () => {
        setUp(["one", "two", "three"]);
        jest.spyOn(service(), "downloadTrack").mockImplementation((async (_match: any, destPath: string) =>
            path.basename(destPath) === "two.flac" ? { success: true, replaced: true } : { success: true }) as any);
        const result = await service().searchAndDownloadAlbum(
            "artist",
            "album",
            [{ title: "one", position: 1 }, { title: "two", position: 2 }, { title: "three", position: 3 }],
            dir,
        );
        expect(result.successful).toBe(3);
        expect(result.files.map((f: string) => path.basename(f)).sort()).toEqual(["one.flac", "three.flac"]);
    });

    it("leaves out a per-song fallback's song written over a file already there", async () => {
        setUp(["zzz", "yyy"]);
        service().searchAndDownloadBatch.mockRestore();
        const hit = (title: string) => ({
            username: "u3", filename: `${title}.flac`, fullPath: `u3\\${title}.flac`, size: 10, quality: "FLAC", score: 90,
        });
        jest.spyOn(service(), "searchTrack").mockImplementation((async (_a: string, title: string) =>
            ({ found: true, bestMatch: hit(title), allMatches: [hit(title)] })) as any);
        jest.spyOn(service(), "downloadTrack").mockImplementation((async (_match: any, destPath: string) =>
            path.basename(destPath) === "two.flac" ? { success: true, replaced: true } : { success: true }) as any);
        const result = await service().searchAndDownloadAlbum(
            "artist",
            "album",
            [{ title: "one", position: 1 }, { title: "two", position: 2 }],
            dir,
        );
        expect(result.successful).toBe(2);
        expect(result.files.map((f: string) => path.basename(f))).toEqual(["one.flac"]);
    });

    it("asked again over a song already in the library, leaves that song once Lidarr takes the album", async () => {
        const music = fs.mkdtempSync(path.join(os.tmpdir(), "kima-slsk-again-"));
        const startFolder = config.music.musicPath;
        useMusicFolder(music);
        const userId = "slsk_again_user";
        try {
            expectLog("error");
            const titles = ["one", "two", "three", "four", "five"];
            setUp(titles);
            const album = path.join(music, "Singles", "artist", "album");
            const owned = path.join(album, "two.flac");
            fs.mkdirSync(album, { recursive: true });
            fs.writeFileSync(owned, "owned");
            // only "one" and "two" come through: 2 of 5 songs is a short attempt
            service().client = {
                download: async (_user: string, fullPath: string) => {
                    if (!/ - (one|two)\.flac$/.test(fullPath)) throw new Error("peer went away");
                    const download = makeDownload();
                    const pipe = download.stream.pipe.bind(download.stream);
                    (download.stream as any).pipe = (to: any) => {
                        const piped = pipe(to);
                        queueMicrotask(() => sendWholeFile(download));
                        return piped;
                    };
                    return download;
                },
                removeDownload: jest.fn(),
            };
            jest.spyOn(service(), "ensureConnected").mockResolvedValue(undefined);
            jest.spyOn(service(), "markUserFailed").mockResolvedValue(undefined);

            const result = await service().searchAndDownloadAlbum(
                "artist", "album", titles.map((title, i) => ({ title, position: i + 1 })), music,
            );
            expect(result.successful).toBe(2);
            expect(result.files).toEqual([path.join(album, "one.flac")]);

            // the acquisition loop hands a short attempt's `files` on as the job's partial files
            await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "x", role: "user", tokenVersion: 0 } });
            await prisma.downloadJob.create({
                data: {
                    id: "slsk_again_job", userId, subject: "artist - album", type: "album", status: "pending",
                    targetMbid: AGAIN_MBID, metadata: { artistName: "artist", albumTitle: "album" },
                },
            });
            jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue({ kind: "absent" } as any);
            jest.spyOn(lidarrService, "addAlbum").mockResolvedValue({ album: { id: 7, foreignAlbumId: AGAIN_MBID } as any });
            await simpleDownloadManager.startDownload(
                "slsk_again_job", "artist", "album", AGAIN_MBID, false, { partialFiles: result.files },
            );

            // the library's song holds the new copy and stays; the attempt's own song is gone
            expect(fs.readFileSync(owned)).toEqual(Buffer.alloc(10, 1));
            expect(fs.readdirSync(album)).toEqual(["two.flac"]);
        } finally {
            useMusicFolder(startFolder);
            await prisma.downloadJob.deleteMany({ where: { userId } });
            await prisma.user.deleteMany({ where: { id: userId } });
            fs.rmSync(music, { recursive: true, force: true });
        }
    });

    it("lets a name go when its download fails, so the next group's try takes the same name", async () => {
        setUp(["Intro", "Intro"]);
        const track = jest
            .spyOn(service(), "downloadTrack")
            .mockImplementation((async (match: any) =>
                match.username === "u1" ? { success: false, error: "peer went away" } : { success: true }) as any);
        const result = await service().searchAndDownloadAlbum(
            "artist",
            "album",
            [{ title: "Intro", position: 1 }, { title: "Intro", position: 2 }],
            dir,
        );
        const names = new Set(track.mock.calls.map((c: any[]) => path.basename(c[1])));
        expect([...names].sort()).toEqual(["Intro (2).flac", "Intro.flac"]);
        expect(result.successful).toBe(2);
        expect(result.files.map((f: string) => path.basename(f)).sort()).toEqual(["Intro (2).flac", "Intro.flac"]);
    });

    it("takes the group's listener off the signal when the group throws", async () => {
        setUp(["one", "two"]);
        jest.spyOn(PQueue.prototype, "add").mockImplementation(() => {
            throw new Error("queue broke");
        });
        const signal = new AbortController().signal;
        const { added, removed } = watchAbortListeners(signal);
        await expect(
            service().searchAndDownloadAlbum(
                "artist",
                "album",
                [{ title: "one", position: 1 }, { title: "two", position: 2 }],
                dir,
                signal,
            ),
        ).rejects.toThrow("queue broke");
        expect(added.length).toBeGreaterThan(0);
        for (const fn of added) expect(removed).toContain(fn);
    });

    it("tries no further group once the search is aborted", async () => {
        setUp(["one", "two"]);
        const controller = new AbortController();
        const add = jest.spyOn(PQueue.prototype, "add");
        jest.spyOn(service(), "downloadTrack").mockImplementation((async () => {
            controller.abort();
            return { success: false, error: "peer went away" };
        }) as any);
        await service().searchAndDownloadAlbum(
            "artist",
            "album",
            [{ title: "one", position: 1 }, { title: "two", position: 2 }],
            dir,
            controller.signal,
        );
        // the first group's two tracks were queued; the second group never was
        const queued = add.mock.instances.filter((queue) => queue !== (soulseekService as any).transferSlots);
        expect(queued).toHaveLength(2);
    });
});

describe("a finished file that is not on disk", () => {
    it("is 'File not written' when the file system says it is not there", async () => {
        const stat = fs.promises.stat.bind(fs.promises);
        jest.spyOn(fs.promises, "stat").mockImplementation(((p: any, ...rest: any[]) =>
            HIDDEN_PART.test(path.basename(String(p)))
                ? Promise.reject(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }))
                : (stat as any)(p, ...rest)) as any);
        const { result, dest } = await runEarly("stat-enoent", sendWholeFile);
        expect(result).toEqual({ success: false, error: "File not written" });
        // the file the mocked answer hid is really there: take it away
        for (const n of partsBeside(dest)) fs.rmSync(path.join(path.dirname(dest), n), { force: true });
    });

    it("does not block the event loop while it is checked", async () => {
        const statSync = jest.spyOn(fs, "statSync");
        const existsSync = jest.spyOn(fs, "existsSync");
        const { result } = await runEarly("stat-async", sendWholeFile);
        expect(result).toMatchObject({ success: true });
        const partChecks = (spy: jest.SpyInstance) => spy.mock.calls.filter((c) => HIDDEN_PART.test(path.basename(String(c[0]))));
        expect(partChecks(statSync)).toHaveLength(0);
        expect(partChecks(existsSync)).toHaveLength(0);
    });
});

describe("a partial file that cannot be removed", () => {
    it("is logged at debug, and the failure is still reported", async () => {
        const rm = fs.promises.rm.bind(fs.promises);
        jest.spyOn(fs.promises, "rm").mockImplementation(((p: any, ...rest: any[]) =>
            HIDDEN_PART.test(path.basename(String(p))) ? Promise.reject(new Error("EBUSY: file busy")) : (rm as any)(p, ...rest)) as any);
        const debug = jest.spyOn(logger, "debug");
        const { result } = await runEarly("rm-fails", (d) => d.events.emit("error", new Error("peer went away")));
        expect(result).toEqual({ success: false, error: UNEXPECTED_FAILURE });
        expect(debug.mock.calls.some((c) => /EBUSY: file busy/.test(String(c[0])))).toBe(true);
        // the file that could not be removed is left for the sweep
        for (const n of fs.readdirSync(dir).filter((n) => HIDDEN_PART.test(n))) fs.rmSync(path.join(dir, n), { force: true });
    });
});

describe("a download its caller stops", () => {
    it("mid-transfer ends cancelled, dropped from the client, with no file and the peer left alone", async () => {
        const stop = new AbortController();
        const { result, leftBehind, removeDownload, cooledDown } = await runEarly("stop-mid", (d) => {
            d.stream.write(Buffer.from("abc"));
            stop.abort();
        }, { signal: stop.signal });
        expect(result).toEqual({ success: false, error: "Cancelled" });
        expect(leftBehind).toBe(false);
        expect(removeDownload).toHaveBeenCalled();
        expect(cooledDown).toBe(false);
    });

    it("mid-transfer is answered only once the client holds nothing more of it", async () => {
        const stop = new AbortController();
        const order: string[] = [];
        const { result } = await runEarly("stop-released", (d) => {
            d.released = new Promise<void>((resolve) => setTimeout(() => {
                order.push("released");
                resolve();
            }, 300));
            stop.abort();
        }, { signal: stop.signal });
        order.push("answered");
        expect(result).toEqual({ success: false, error: "Cancelled" });
        expect(order).toEqual(["released", "answered"]);
    });

    it("while its last bytes land ends cancelled, with nothing moved into place", async () => {
        const stop = new AbortController();
        const stat = fs.promises.stat;
        jest.spyOn(fs.promises, "stat").mockImplementation(async (...args: Parameters<typeof stat>) => {
            stop.abort();
            return stat(...args);
        });
        const { result, leftBehind } = await runEarly("stop-landing", sendWholeFile, { signal: stop.signal });
        expect(result).toEqual({ success: false, error: "Cancelled" });
        expect(leftBehind).toBe(false);
    });

    it("before it starts never asks the peer", async () => {
        const service = soulseekService as any;
        const download = jest.fn();
        service.client = { download, removeDownload: jest.fn() };
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        const stop = new AbortController();
        stop.abort();
        const result = await service.downloadTrack(
            { username: "early", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
            path.join(dir, "early.flac"), 0, false, { signal: stop.signal },
        );
        expect(result).toEqual({ success: false, error: "Cancelled" });
        expect(download).not.toHaveBeenCalled();
    });

    it("while Kima is still signing in to Soulseek ends cancelled at once, never asking the peer", async () => {
        const service = soulseekService as any;
        const download = jest.fn();
        service.client = { download, removeDownload: jest.fn() };
        let signedIn!: () => void;
        jest.spyOn(service, "ensureConnected").mockReturnValue(new Promise<void>((r) => { signedIn = r; }));
        const stop = new AbortController();
        const pending = service.downloadTrack(
            { username: "early", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
            path.join(dir, "signing-in.flac"), 0, false, { signal: stop.signal },
        );
        stop.abort();
        const result = await Promise.race([pending, new Promise((r) => setTimeout(() => r("still waiting"), 200))]);
        expect(result).toEqual({ success: false, error: "Cancelled" });

        signedIn();
        await new Promise((r) => setImmediate(r));
        expect(download).not.toHaveBeenCalled();
    });

    it("while the peer is still being reached ends cancelled at once, and lets go of the download when it comes", async () => {
        const service = soulseekService as any;
        const late = makeDownload();
        let reached!: (d: DownloadWithToken) => void;
        const removeDownload = jest.fn();
        service.client = {
            download: () => new Promise<DownloadWithToken>((r) => { reached = r; }),
            removeDownload,
        };
        jest.spyOn(service, "ensureConnected").mockResolvedValue(undefined);
        const before = fs.readdirSync(dir);
        const stop = new AbortController();
        const pending = service.downloadTrack(
            { username: "slow", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 },
            path.join(dir, "reaching.flac"), 0, false, { signal: stop.signal },
        );
        while (!reached) await new Promise((r) => setImmediate(r));
        stop.abort();
        const result = await Promise.race([pending, new Promise((r) => setTimeout(() => r("still waiting"), 200))]);
        expect(result).toEqual({ success: false, error: "Cancelled" });

        reached(late);
        await new Promise((r) => setImmediate(r));
        expect(removeDownload).toHaveBeenCalledWith(late);
        expect(late.stream.destroyed).toBe(true);
        expect(fs.readdirSync(dir)).toEqual(before);
    });
});

describe("a stop reaches the transfers a batch or an album download is running", () => {
    const service = () => soulseekService as any;
    const filesUnder = (root: string): string[] =>
        fs.readdirSync(root, { withFileTypes: true }).flatMap((e) =>
            e.isDirectory() ? filesUnder(path.join(root, e.name)) : [path.join(root, e.name)]);

    /** A peer whose transfer starts and never ends: the stop is the only thing that ends it. */
    function runningTransfer() {
        const download = makeDownload();
        const removeDownload = jest.fn();
        service().client = { download: async () => download, removeDownload };
        jest.spyOn(service(), "ensureConnected").mockResolvedValue(undefined);
        const markUserFailed = jest.spyOn(service(), "markUserFailed").mockResolvedValue(undefined);
        jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
        const started = async () => {
            while (download.stream.listenerCount("error") === 0) await tick();
            download.stream.write(Buffer.from("abc"));
            await new Promise((resolve) => setTimeout(resolve, 20));
        };
        return { download, removeDownload, markUserFailed, started };
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

    it("cancels the running transfer of a batch and leaves no file", async () => {
        expectLog("error");
        const music = fs.mkdtempSync(path.join(os.tmpdir(), "kima-slsk-stop-batch-"));
        try {
            const t = runningTransfer();
            const hit = { username: "peer", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "FLAC", score: 90 };
            jest.spyOn(service(), "searchTrack").mockResolvedValue({ found: true, bestMatch: hit, allMatches: [hit] });
            const stop = new AbortController();

            const batch = service().searchAndDownloadBatch([{ artist: "X", title: "One", album: "b" }], music, stop.signal, 2);
            await t.started();
            expect(filesUnder(music)).not.toEqual([]);
            stop.abort();
            const result = await batch;
            await settle();

            expect(t.removeDownload).toHaveBeenCalledWith(t.download);
            expect(t.download.stream.destroyed).toBe(true);
            expect(filesUnder(music)).toEqual([]);
            expect(result.outcomes[0].downloaded).toBe(false);
            expect(result.successful).toBe(0);
            expect(result.files).toEqual([]);
            // the cancelled task records its own end after the batch returned, and the answer does not change
            expect(result.errors).toEqual([expect.stringContaining("Download rejected")]);
            expect(t.markUserFailed).not.toHaveBeenCalled();
        } finally {
            fs.rmSync(music, { recursive: true, force: true });
        }
    });

    it("cancels the running transfers of an album and leaves no file", async () => {
        expectLog("error");
        const music = fs.mkdtempSync(path.join(os.tmpdir(), "kima-slsk-stop-album-"));
        try {
            const t = runningTransfer();
            const responses = ["u1"].map((user) => ({
                username: user,
                slotsFree: true,
                files: ["one", "two"].map((title, i) => ({ filename: `${user}\\album\\0${i + 1} - ${title}.flac`, size: 10n, attrs: new Map() })),
            }));
            jest.spyOn(service(), "rateLimitedSearch").mockResolvedValue(responses);
            jest.spyOn(service(), "blockedUsersAmong").mockResolvedValue(new Set());
            const stop = new AbortController();

            const album = service().searchAndDownloadAlbum(
                "artist", "album", [{ title: "one", position: 1 }, { title: "two", position: 2 }], music, stop.signal);
            await t.started();
            expect(filesUnder(music)).not.toEqual([]);
            stop.abort();
            const result = await album;
            await settle();

            expect(t.removeDownload).toHaveBeenCalledWith(t.download);
            expect(t.download.stream.destroyed).toBe(true);
            expect(filesUnder(music)).toEqual([]);
            expect(result.successful).toBe(0);
            expect(result.files).toEqual([]);
            // a stopped transfer is not a peer's failure
            expect(result.errors).toEqual([]);
            expect(t.markUserFailed).not.toHaveBeenCalled();
        } finally {
            fs.rmSync(music, { recursive: true, force: true });
        }
    });

    it("tries no further match, and does not wait out the pause between matches, once stopped", async () => {
        const stop = new AbortController();
        const matches = ["u1", "u2"].map((username) => ({
            username, filename: "a.flac", fullPath: "a.flac", size: 10, quality: "FLAC", score: 90,
        }));
        const track = jest.spyOn(service(), "downloadTrack").mockImplementation((async () => {
            stop.abort();
            return { success: false, error: "Cancelled" };
        }) as any);

        jest.spyOn(service(), "searchTrack").mockResolvedValue({ found: true, bestMatch: matches[0], allMatches: matches });

        const answer: any = await Promise.race([
            service().searchAndDownloadBatch([{ artist: "X", title: "One", album: "b" }], dir, stop.signal, 2),
            new Promise((resolve) => setTimeout(() => resolve("still waiting"), 300)),
        ]);

        expect(answer).not.toBe("still waiting");
        expect(answer.outcomes).toEqual([{ downloaded: false, error: expect.any(String) }]);
        expect(track).toHaveBeenCalledTimes(1);
        expect(track.mock.calls[0][4]).toEqual({ signal: stop.signal });
    });
});

describe("isPeerFault", () => {
    it("is true for the client's typed peer error and for a socket error", async () => {
        const { isPeerFault } = await import("../soulseek");
        expect(isPeerFault(new PeerFaultError("getPeerAddress timed out", "timeout"))).toBe(true);
        expect(isPeerFault(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBe(true);
    });

    it("is false for a plain error, whatever its message says, and for a file or non-error fault", async () => {
        const { isPeerFault } = await import("../soulseek");
        expect(isPeerFault(new Error("Connection closed before transfer completed"))).toBe(false);
        expect(isPeerFault(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))).toBe(false);
        expect(isPeerFault("connection closed")).toBe(false);
        expect(isPeerFault(undefined)).toBe(false);
    });
});

describe("what the Soulseek status reads swallow", () => {
    const service = () => soulseekService as any;

    it("logs a settings read that fails, and still answers not set up", async () => {
        const debug = jest.spyOn(logger, "debug").mockImplementation(() => {});
        jest.spyOn(service(), "isSetUp").mockRejectedValue(new Error("db down"));

        await expect(soulseekService.isAvailable()).resolves.toBe(false);

        expect(debug).toHaveBeenCalledWith(expect.stringContaining("Soulseek counts as not set up: db down"));
    });

    it("logs a settings read that fails, and still answers the connection without a username", async () => {
        const debug = jest.spyOn(logger, "debug").mockImplementation(() => {});
        jest.spyOn(service(), "getSettings").mockRejectedValue(new Error("db down"));

        await expect(soulseekService.getStatus()).resolves.toEqual({ connected: false, username: null });

        expect(debug).toHaveBeenCalledWith(expect.stringContaining("settings for the status: db down"));
    });
});

describe("the number of Soulseek downloads at once is the one setting", () => {
    const service = () => soulseekService as any;
    const track = (title: string) => ({ artist: "X", title, album: "b" });
    const hit = { username: "u", filename: "f.flac", fullPath: "u\\f.flac", size: 10, quality: "FLAC", score: 90 };
    const found = { found: true, bestMatch: hit, allMatches: [hit] };

    const setConcurrency = async (soulseekConcurrentDownloads: number) => {
        await prisma.systemSettings.update({ where: { id: "default" }, data: { soulseekConcurrentDownloads } });
        invalidateSystemSettingsCache();
    };

    /** A mock body that counts how many calls overlap, and the most that ever did. */
    const overlap = () => {
        const seen = { now: 0, most: 0 };
        const run = async <T>(result: T): Promise<T> => {
            seen.now++;
            seen.most = Math.max(seen.most, seen.now);
            await new Promise((resolve) => setTimeout(resolve, 15));
            seen.now--;
            return result;
        };
        return { seen, run };
    };

    afterEach(() => setConcurrency(SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT));

    describe("for a batch of tracks that is given no count", () => {
        beforeEach(() => {
            jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
        });

        it.each([2, 3])("searches and downloads %i at a time when the setting says so", async (setting) => {
            await setConcurrency(setting);
            const searches = overlap();
            const downloads = overlap();
            jest.spyOn(service(), "searchTrack").mockImplementation((() => searches.run(found)) as any);
            jest.spyOn(service(), "downloadWithRetry").mockImplementation((() =>
                downloads.run({ success: true, filePath: "/m/a.flac" })) as any);

            await service().searchAndDownloadBatch(["a", "b", "c", "d", "e", "f"].map(track), dir);

            expect(searches.seen.most).toBe(setting);
            expect(downloads.seen.most).toBe(setting);
        });
    });

    it("keeps a batch told an older count within the setting as it is now", async () => {
        await setConcurrency(2);
        jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
        jest.spyOn(service(), "searchTrack").mockResolvedValue(found);
        const downloads = overlap();
        jest.spyOn(service(), "downloadTrack").mockImplementation((() => downloads.run({ success: true })) as any);

        const result = await service().searchAndDownloadBatch(["a", "b", "c", "d", "e"].map(track), dir, undefined, 4);

        expect(result.successful).toBe(5);
        expect(downloads.seen.most).toBe(2);
    });

    describe("for an album's songs", () => {
        const file = (user: string, n: number) => ({
            filename: `${user}\\album\\0${n} - song ${n}.flac`,
            size: 10n,
            attrs: new Map(),
        });
        const titles = [1, 2, 3, 4, 5, 6].map((n) => `song ${n}`);
        const wanted = titles.map((title, i) => ({ title, position: i + 1 }));

        beforeEach(() => {
            jest.spyOn(service(), "sweepStalePartFiles").mockResolvedValue(undefined);
            jest.spyOn(service(), "blockedUsersAmong").mockResolvedValue(new Set());
            jest.spyOn(service(), "rateLimitedSearch").mockResolvedValue([
                { username: "u1", slotsFree: true, files: titles.map((_, i) => file("u1", i + 1)) },
            ]);
        });

        it.each([2, 3, 5])("downloads %i of its songs at a time when the setting says so", async (setting) => {
            await setConcurrency(setting);
            const downloads = overlap();
            jest.spyOn(service(), "downloadTrack").mockImplementation((() => downloads.run({ success: true })) as any);

            const result = await service().searchAndDownloadAlbum("artist", "album", wanted, dir);

            expect(result.successful).toBe(6);
            expect(downloads.seen.most).toBe(setting);
        });

        it("downloads no more than the setting says in all, whatever the number of albums at once", async () => {
            await setConcurrency(2);
            const downloads = overlap();
            jest.spyOn(service(), "downloadTrack").mockImplementation((() => downloads.run({ success: true })) as any);

            const both = await Promise.all([
                service().searchAndDownloadAlbum("artist", "album", wanted, dir),
                service().searchAndDownloadAlbum("artist", "album two", wanted, dir),
            ]);

            expect(both.map((r) => r.successful)).toEqual([6, 6]);
            expect(downloads.seen.most).toBe(2);
        });

        it("counts single-song retries and manual downloads in the same total as the albums", async () => {
            await setConcurrency(2);
            const downloads = overlap();
            jest.spyOn(service(), "downloadTrack").mockImplementation((() => downloads.run({ success: true })) as any);
            const file = { username: "u", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 };

            await Promise.all([
                service().searchAndDownloadAlbum("artist", "album", wanted, dir),
                service().downloadBestMatch("artist", "one", "album", [file], dir),
                service().downloadBestMatch("artist", "two", "album", [file], dir),
                service().downloadInSlot(file, path.join(dir, "manual.flac"), 0, false, {}),
            ]);

            expect(downloads.seen.most).toBe(2);
        });

        it("answers a stop of a running download once the download has ended, and holds its slot until then", async () => {
            await setConcurrency(1);
            let end!: () => void;
            const ending = new Promise<void>((resolve) => (end = resolve));
            const downloadTrack = jest.spyOn(service(), "downloadTrack")
                .mockImplementationOnce((() => ending.then(() => ({ success: false, error: "Cancelled" }))) as any)
                .mockImplementation((() => Promise.resolve({ success: true })) as any);
            const file = { username: "u", filename: "a.flac", fullPath: "a.flac", size: 10, quality: "flac", score: 10 };
            const controller = new AbortController();
            let answered = false;
            const stopped = service().downloadInSlot(file, path.join(dir, "a.flac"), 0, false, { signal: controller.signal })
                .then((result: unknown) => { answered = true; return result; });
            await new Promise((resolve) => setTimeout(resolve, 20));
            const next = service().downloadInSlot(file, path.join(dir, "b.flac"), 0, false, {});

            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 50));
            try {
                expect(answered).toBe(false);
                expect(downloadTrack).toHaveBeenCalledTimes(1);
            } finally {
                end();
            }

            expect(await stopped).toMatchObject({ success: false });
            expect(await next).toMatchObject({ success: true });
            expect(downloadTrack).toHaveBeenCalledTimes(2);
        });

        it("stops an album that is waiting for a free download when its signal aborts", async () => {
            await setConcurrency(1);
            jest.spyOn(service(), "searchAndDownloadBatch").mockResolvedValue({ successful: 0, failed: 0, files: [], errors: [], outcomes: [] });
            let release!: () => void;
            const held = new Promise<void>((resolve) => (release = resolve));
            const downloadTrack = jest.spyOn(service(), "downloadTrack").mockImplementation((() =>
                held.then(() => ({ success: true }))) as any);
            const holding = service().searchAndDownloadAlbum("artist", "holder", wanted.slice(0, 1), dir);
            await new Promise((resolve) => setTimeout(resolve, 50));
            const controller = new AbortController();
            const waiting = service().searchAndDownloadAlbum("artist", "waiter", wanted.slice(0, 1), dir, controller.signal);
            await new Promise((resolve) => setTimeout(resolve, 50));

            controller.abort();
            const result = await waiting;
            release();
            await holding;

            expect(result.successful).toBe(0);
            expect(downloadTrack).toHaveBeenCalledTimes(1);
        });

        it("tells an album's watch when its songs wait for a free download, take it and give it back", async () => {
            await setConcurrency(1);
            jest.spyOn(service(), "searchAndDownloadBatch").mockResolvedValue({ successful: 0, failed: 0, files: [], errors: [], outcomes: [] });
            let release!: () => void;
            const held = new Promise<void>((resolve) => (release = resolve));
            jest.spyOn(service(), "downloadTrack").mockImplementation((() => held.then(() => ({ success: true }))) as any);
            const heard = { waiting: 0, running: 0 };
            const watch = (change: { waiting?: number; running?: number }) => {
                heard.waiting += change.waiting ?? 0;
                heard.running += change.running ?? 0;
            };
            const holding = service().searchAndDownloadAlbum("artist", "holder", wanted.slice(0, 1), dir);
            await new Promise((resolve) => setTimeout(resolve, 50));

            const waiting = service().searchAndDownloadAlbum("artist", "waiter", wanted.slice(0, 1), dir, undefined, watch);
            await new Promise((resolve) => setTimeout(resolve, 50));
            const whileWaiting = { ...heard };
            release();
            await Promise.all([holding, waiting]);

            expect(whileWaiting).toEqual({ waiting: 1, running: 0 });
            expect(heard).toEqual({ waiting: 0, running: 0 });
        });

        it("tells the watch nothing is waiting when the album is stopped while it waits", async () => {
            await setConcurrency(1);
            jest.spyOn(service(), "searchAndDownloadBatch").mockResolvedValue({ successful: 0, failed: 0, files: [], errors: [], outcomes: [] });
            let release!: () => void;
            const held = new Promise<void>((resolve) => (release = resolve));
            jest.spyOn(service(), "downloadTrack").mockImplementation((() => held.then(() => ({ success: true }))) as any);
            const heard = { waiting: 0, running: 0 };
            const watch = (change: { waiting?: number; running?: number }) => {
                heard.waiting += change.waiting ?? 0;
                heard.running += change.running ?? 0;
            };
            const holding = service().searchAndDownloadAlbum("artist", "holder", wanted.slice(0, 1), dir);
            await new Promise((resolve) => setTimeout(resolve, 50));
            const controller = new AbortController();
            const waiting = service().searchAndDownloadAlbum("artist", "waiter", wanted.slice(0, 1), dir, controller.signal, watch);
            await new Promise((resolve) => setTimeout(resolve, 50));

            controller.abort();
            await waiting;
            // Read while the other album still holds the only transfer: the stop did not wait for its turn.
            expect(heard).toEqual({ waiting: 0, running: 0 });
            release();
            await holding;
        });

        it("does not count an album's wait for free downloads against its time limit, while a download holding one still does", async () => {
            expectLog("error"); // the stopped album's downloads reject with its time limit
            await setConcurrency(2);
            const limits = new Map<unknown, () => void>();
            const realSetTimeout = global.setTimeout;
            const realClearTimeout = global.clearTimeout;
            jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
                if (ms === undefined || ms > MAX_ACQUISITION_MS || ms < MAX_ACQUISITION_MS - 120_000) {
                    return (realSetTimeout as any)(fn, ms, ...rest);
                }
                const handle = realSetTimeout(() => undefined, 0);
                limits.set(handle, fn);
                return handle;
            }) as any);
            jest.spyOn(global, "clearTimeout").mockImplementation(((handle: any) => {
                limits.delete(handle);
                return realClearTimeout(handle);
            }) as any);
            // The first album's two downloads hold both until its limit stops them; every later one lands at once.
            let started = 0;
            jest.spyOn(service(), "downloadTrack").mockImplementation(((...args: any[]) => {
                if (started++ >= 2) return Promise.resolve({ success: true });
                const signal: AbortSignal = args[4].signal;
                return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ success: false, error: "Cancelled" })));
            }) as any);
            const heard = { waiting: 0 };
            const album = (name: string, tap?: typeof heard) =>
                (acquisitionService as any).runUnderAlbumLimit({ userId: "u" }, async (context: any) => {
                    const watch = (change: { waiting?: number; running?: number }) => {
                        if (tap) tap.waiting += change.waiting ?? 0;
                        context.watch(change);
                    };
                    const result = await service().searchAndDownloadAlbum("artist", name, wanted.slice(0, 2), dir, context.signal, watch);
                    return { ...result, limitEndedIt: context.stops.limit.aborted };
                });

            try {
                const first = album("holder");
                while (started < 2) await new Promise((resolve) => setTimeout(resolve, 10));
                const second = album("waiter", heard);
                while (heard.waiting < 2) await new Promise((resolve) => setTimeout(resolve, 10));
                expect(limits.size).toBe(1);

                [...limits.values()][0]();
                const [firstResult, secondResult] = await Promise.all([first, second]);

                expect(firstResult).toMatchObject({ limitEndedIt: true, successful: 0 });
                expect(secondResult).toMatchObject({ limitEndedIt: false, successful: 2 });
            } finally {
                (global.setTimeout as unknown as jest.SpyInstance).mockRestore();
                (global.clearTimeout as unknown as jest.SpyInstance).mockRestore();
            }
        });

        it("searches the songs it fell back to as many at a time as the setting says", async () => {
            await setConcurrency(3);
            jest.spyOn(service(), "rateLimitedSearch").mockResolvedValue([]);
            const batch = jest
                .spyOn(service(), "searchAndDownloadBatch")
                .mockResolvedValue({ successful: 0, failed: 0, files: [], errors: [], outcomes: [] });
            const signal = new AbortController().signal;

            await service().searchAndDownloadAlbum("artist", "album", wanted.slice(0, 2), dir, signal);

            expect(batch).toHaveBeenCalledWith(expect.any(Array), dir, signal, 3, undefined);
        });
    });
});
