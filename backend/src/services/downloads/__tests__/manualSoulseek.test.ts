/**
 * `requestManualDownload` answers through its interface: a new peer file opens a pending job and queues its download,
 * a second request for the same file answers the running job, and no more than 200 wait. One download at a time writes
 * a file in the music folder: another person asking is told it is queued by another user. A library song already at
 * the place is in `soulseekDownloadJob.route.test.ts`. Real database and folder; the Soulseek client stands in.
 * Its whole lifecycle through the route is in `soulseekDownloadJob.route.test.ts`.
 */
const mockDownloadInSlot = jest.fn();
const mockRemovePartFilesIn = jest.fn();
jest.mock("../../soulseek", () => ({
    soulseekService: {
        downloadInSlot: (...a: unknown[]) => mockDownloadInSlot(...a),
        removePartFilesIn: (...a: unknown[]) => mockRemovePartFilesIn(...a),
    },
}));
jest.mock("../../../workers/scanRequest", () => ({ requestScan: jest.fn().mockResolvedValue({ queued: true }) }));

import fs from "fs";
import os from "os";
import path from "path";
import { config, useMusicFolder } from "../../../config";
import { prisma } from "../../../utils/db";
import * as systemSettings from "../../../utils/systemSettings";
import * as downloadJobs from "../jobs";
import { removeInterruptedPartFiles, requestManualDownload } from "../manualSoulseek";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";

const USER = "dl_manual_user";
const OTHER = "dl_manual_other";
const startFolder = config.music.musicPath;
let folder: string;
const peerFile = { username: "peer", fullPath: "share\\Low\\Things\\03 Sunflower.flac", filename: "03 Sunflower.flac",
    size: 0, quality: "unknown", score: 0 };
const ask = () => requestManualDownload({ userId: USER, subject: "Low - Sunflower", peerFile, artist: "Low", album: "Things" });

beforeAll(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "slsk-manual-"));
    useMusicFolder(folder);
    await prisma.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
    for (const id of [USER, OTHER]) {
        await prisma.user.create({ data: { id, username: id, passwordHash: "x", role: "user", tokenVersion: 0 } });
    }
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    mockDownloadInSlot.mockReset();
    mockRemovePartFilesIn.mockReset();
    fs.rmSync(path.join(folder, "Low"), { recursive: true, force: true });
    await prisma.downloadJob.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await prisma.notification.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
});

afterAll(async () => {
    useMusicFolder(startFolder);
    fs.rmSync(folder, { recursive: true, force: true });
    await prisma.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
    await closeEngineConnections();
});

it("opens a manual job and queues its download; the same peer file again answers that job", async () => {
    let finish!: (result: { success: boolean; error?: string }) => void;
    mockDownloadInSlot.mockReturnValue(new Promise((resolve) => (finish = resolve)));

    const first = await ask();
    const second = await ask();

    expect(first.kind).toBe("started");
    const jobId = (first as { jobId: string }).jobId;
    expect(second).toEqual({ kind: "alreadyRunning", jobId });
    const job = await prisma.downloadJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(job).toMatchObject({ type: downloadJobs.MANUAL_SOULSEEK_TYPE, subject: "Low - Sunflower" });
    while (mockDownloadInSlot.mock.calls.length < 1) await new Promise((r) => setTimeout(r, 20));
    expect(mockDownloadInSlot.mock.calls[0][0]).toEqual(peerFile);
    finish({ success: false, error: "peer refused" });
    while (await downloadJobs.stillActive(jobId)) await new Promise((r) => setTimeout(r, 20));
    expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: jobId } })).error).toBe("peer refused");
});

it("at start, clears the partial files left in the folders of the downloads a restart stopped", async () => {
    let finish!: (result: { success: boolean }) => void;
    mockDownloadInSlot.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await ask();
    while (mockDownloadInSlot.mock.calls.length < 1) await new Promise((r) => setTimeout(r, 20));

    try {
        await removeInterruptedPartFiles(await downloadJobs.failInterrupted());
        expect(mockRemovePartFilesIn.mock.calls).toEqual([[path.join(path.resolve(folder), "Low", "Things"), undefined]]);
    } finally {
        finish({ success: false });
    }
});

it("given a time, clears only the partial files written before it, so a download running now keeps its own", async () => {
    let finish!: (result: { success: boolean }) => void;
    mockDownloadInSlot.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await ask();
    while (mockDownloadInSlot.mock.calls.length < 1) await new Promise((r) => setTimeout(r, 20));
    const before = new Date("2026-12-01T00:00:00.000Z");

    try {
        await removeInterruptedPartFiles(await downloadJobs.failInterrupted(), before);
        expect(mockRemovePartFilesIn.mock.calls).toEqual([[path.join(path.resolve(folder), "Low", "Things"), before]]);
    } finally {
        finish({ success: false });
    }
});

describe("the cap of 200 waiting downloads", () => {
    const fileNo = (n: number) => ({ ...peerFile, fullPath: `share\\Low\\cap\\${n}.flac`, filename: `${n}.flac` });
    const askFor = (n: number) => requestManualDownload({
        userId: USER, subject: `Low - ${n}`, peerFile: fileNo(n), artist: "Low", album: "cap",
    });
    type Outcome = Awaited<ReturnType<typeof requestManualDownload>>;
    const countOf = (outcomes: Outcome[], kind: Outcome["kind"]) => outcomes.filter((o) => o.kind === kind).length;

    // One download at a time, held by a first one that never ends, so every later one waits.
    beforeEach(async () => {
        jest.spyOn(systemSettings, "getSystemSettings")
            .mockResolvedValue({ soulseekConcurrentDownloads: 1 } as Awaited<ReturnType<typeof systemSettings.getSystemSettings>>);
        mockDownloadInSlot.mockImplementation((_file, _dest, _a, _b, { signal }: { signal: AbortSignal }) =>
            new Promise((resolve) => signal.addEventListener("abort", () => resolve({ success: false, error: "stopped" }))));
        expect((await askFor(0)).kind).toBe("started");
        while (mockDownloadInSlot.mock.calls.length < 1) await new Promise((r) => setTimeout(r, 20));
    });

    afterEach(async () => {
        await downloadJobs.cancel(await prisma.downloadJob.findMany({ where: { userId: USER }, select: { id: true } }));
        jest.restoreAllMocks();
        mockDownloadInSlot.mockReset();
    });

    it("lets exactly 200 wait when 250 arrive together", async () => {
        const outcomes = await Promise.all(Array.from({ length: 250 }, (_, i) => askFor(i + 1)));
        expect({ started: countOf(outcomes, "started"), full: countOf(outcomes, "full") }).toEqual({ started: 200, full: 50 });
    }, 60_000);

    it("takes no waiting place for a request answered already downloading", async () => {
        await Promise.all(Array.from({ length: 199 }, (_, i) => askFor(i + 1)));

        const [again, last, over] = await Promise.all([askFor(1), askFor(300), askFor(301)]);

        expect(again.kind).toBe("alreadyRunning");
        expect([last.kind, over.kind].sort()).toEqual(["full", "started"]);
    }, 60_000);

    it("a job cancelled while it is being opened leaves its waiting transfer, so asking again opens a new one", async () => {
        const createOnce = downloadJobs.createOnce;
        jest.spyOn(downloadJobs, "createOnce").mockImplementationOnce(async (input) => {
            const made = await createOnce(input);
            if ("created" in made) await downloadJobs.cancel([made.created]);
            return made;
        });
        const cancelled = await askFor(1);

        const again = await askFor(1);

        expect(again).toMatchObject({ kind: "started" });
        expect((again as { jobId: string }).jobId).not.toBe((cancelled as { jobId: string }).jobId);
    }, 60_000);

    it("gives back the place of a request whose job could not be opened", async () => {
        await Promise.all(Array.from({ length: 199 }, (_, i) => askFor(i + 1)));
        jest.spyOn(downloadJobs, "createOnce").mockRejectedValueOnce(new Error("database gone"));

        await expect(askFor(300)).rejects.toThrow("database gone");

        expect((await askFor(301)).kind).toBe("started");
        expect((await askFor(302)).kind).toBe("full");
    }, 60_000);
});

describe("one transfer per file in the music folder", () => {
    const destination = () => path.join(folder, "Low", "Things", "03 Sunflower.flac");
    const askAs = (userId: string, peer = "peer") => requestManualDownload({
        userId, subject: "Low - Sunflower", peerFile: { ...peerFile, username: peer }, artist: "Low", album: "Things",
    });
    const jobOf = async (outcome: Awaited<ReturnType<typeof requestManualDownload>>) => {
        if (!("jobId" in outcome)) throw new Error(`no job: ${outcome.kind}`);
        return prisma.downloadJob.findUniqueOrThrow({ where: { id: outcome.jobId } });
    };
    const settled = async (outcome: Awaited<ReturnType<typeof requestManualDownload>>) => {
        while (downloadJobs.isActive((await jobOf(outcome)).status)) await new Promise((r) => setTimeout(r, 20));
        await downloadJobs.whenIdle();
        return jobOf(outcome);
    };
    const transferStarted = async () => {
        while (mockDownloadInSlot.mock.calls.length < 1) await new Promise((r) => setTimeout(r, 20));
    };
    afterEach(() => jest.restoreAllMocks());

    /** Each transfer is held until `land` writes its file (answering it as the service does) or `refuse` fails it. */
    const holdTransfers = () => {
        const held: Array<{ land: () => void; refuse: (error: string) => void }> = [];
        mockDownloadInSlot.mockImplementation((_file: unknown, dest: string, _a: unknown, _b: unknown, options: { signal: AbortSignal }) =>
            new Promise((resolve) => {
                options.signal.addEventListener("abort", () => resolve({ success: false, error: "Cancelled" }), { once: true });
                held.push({
                    land: () => {
                        fs.mkdirSync(path.dirname(dest), { recursive: true });
                        fs.writeFileSync(dest, "mine");
                        const { dev, ino } = fs.statSync(dest);
                        resolve({ success: true, landed: { dev, ino } });
                    },
                    refuse: (error) => resolve({ success: false, error }),
                });
            }));
        return held;
    };

    it("two people asking for the same file at once: one download, the other told it is queued by another user", async () => {
        const held = holdTransfers();

        const outcomes = await Promise.all([askAs(USER), askAs(OTHER)]);

        expect(outcomes.map((o) => o.kind).sort()).toEqual(["queuedByOther", "started"]);
        const started = outcomes.find((o) => o.kind === "started")!;
        await transferStarted();
        held[0].land();
        expect((await settled(started)).status).toBe("completed");
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
        expect(await prisma.downloadJob.count({ where: { userId: { in: [USER, OTHER] } } })).toBe(1);
    });

    it("two people asking at once for one file under names that differ only in case get one download", async () => {
        const held = holdTransfers();
        const shouted = requestManualDownload({
            userId: OTHER, subject: "LOW - Sunflower", peerFile: { ...peerFile, username: "another-peer" },
            artist: "LOW", album: "THINGS",
        });

        const outcomes = await Promise.all([askAs(USER), shouted]);

        expect(outcomes.map((o) => o.kind).sort()).toEqual(["queuedByOther", "started"]);
        await transferStarted();
        held[0].land();
        await settled(outcomes.find((o) => o.kind === "started")!);
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
    });

    it("the same person asking twice at once, from two peers, gets one download", async () => {
        const held = holdTransfers();

        const outcomes = await Promise.all([askAs(USER), askAs(USER, "another-peer")]);

        expect(outcomes.map((o) => o.kind).sort()).toEqual(["alreadyRunning", "started"]);
        const [first, second] = outcomes;
        expect((first as { jobId: string }).jobId).toBe((second as { jobId: string }).jobId);
        await transferStarted();
        held[0].land();
        await settled(first);
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
    });

    it("the same person asking for the same song from another peer is answered with the download already running", async () => {
        const held = holdTransfers();
        const first = await askAs(USER);

        const second = await askAs(USER, "another-peer");

        expect(second).toEqual({ kind: "alreadyRunning", jobId: (first as { jobId: string }).jobId });
        await transferStarted();
        held[0].land();
        await settled(first);
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(1);
    });

    it("once the first person's download is cancelled, another person asking gets their own", async () => {
        const held = holdTransfers();
        const mine = await askAs(USER);
        await transferStarted();
        expect(await askAs(OTHER)).toEqual({ kind: "queuedByOther" });

        await downloadJobs.cancel([{ id: (mine as { jobId: string }).jobId }]);
        const theirs = await askAs(OTHER);

        expect(theirs.kind).toBe("started");
        while (held.length < 2) await new Promise((r) => setTimeout(r, 20));
        held[1].land();
        expect((await settled(theirs)).status).toBe("completed");
        expect(mockDownloadInSlot).toHaveBeenCalledTimes(2);
    });

    it("another person asking while the first person's job fails to open gets their own download", async () => {
        const held = holdTransfers();
        jest.spyOn(downloadJobs, "createOnce").mockImplementationOnce(async () => {
            await new Promise((r) => setTimeout(r, 50));
            throw new Error("database gone");
        });

        const outcomes = await Promise.all([askAs(USER), askAs(OTHER)].map((p) => p.catch((e: Error) => e.message)));

        expect(outcomes.map((o) => (typeof o === "string" ? o : o.kind)).sort()).toEqual(["database gone", "started"]);
        await transferStarted();
        held[0].refuse("peer refused");
        await settled(outcomes.find((o) => typeof o !== "string" && o.kind === "started") as Exclude<typeof outcomes[number], string>);
    });

    it("another person asking while a failed download is still settling is not told it is queued", async () => {
        const held = holdTransfers();
        const fail = downloadJobs.fail;
        let release!: () => void;
        const settling = new Promise<void>((r) => (release = r));
        jest.spyOn(downloadJobs, "fail").mockImplementationOnce(async (...args) => {
            const failed = await fail(...args);
            await settling;
            return failed;
        });
        const mine = await askAs(USER);
        await transferStarted();
        held[0].refuse("peer refused");
        while (downloadJobs.isActive((await jobOf(mine)).status)) await new Promise((r) => setTimeout(r, 20));

        const theirs = askAs(OTHER);
        await new Promise((r) => setTimeout(r, 100));
        release();

        expect((await theirs).kind).toBe("started");
        while (held.length < 2) await new Promise((r) => setTimeout(r, 20));
        held[1].refuse("peer refused");
        await settled(await theirs);
    });

    // A cancel is saved before its transfer is told; here the transfer is never told, so only the saved state stops it.
    it.each([["another person", OTHER], ["the same person", USER]])(
        "%s asking after a cancel is saved, before its transfer stops, gets a new download", async (_who, asker) => {
            const held = holdTransfers();
            const mine = await askAs(USER);
            await transferStarted();
            await prisma.downloadJob.update({ where: { id: (mine as { jobId: string }).jobId }, data: { status: "failed" } });

            const again = await askAs(asker);

            expect(again.kind).toBe("started");
            expect((again as { jobId: string }).jobId).not.toBe((mine as { jobId: string }).jobId);
            while (held.length < 2) await new Promise((r) => setTimeout(r, 20));
            held[1].refuse("peer refused");
            await settled(again);
        });

    it("a download stopped as its file lands removes the file it wrote", async () => {
        const held = holdTransfers();
        const mine = await askAs(USER);
        await transferStarted();
        // The stop reaches the job just before it completes.
        jest.spyOn(downloadJobs, "complete").mockResolvedValueOnce([]);

        held[0].land();

        while (fs.existsSync(destination())) await new Promise((r) => setTimeout(r, 20));
        await downloadJobs.cancel([{ id: (mine as { jobId: string }).jobId }]);
    });

    it.each([["with", false], ["without", true]])("a stopped download whose file lands leaves a file another writer put in its place, %s hard links", async (_case, noLinks) => {
        if (noLinks) jest.spyOn(fs.promises, "link").mockRejectedValue(Object.assign(new Error("no links"), { code: "EPERM" }));
        const held = holdTransfers();
        const mine = await askAs(USER);
        await transferStarted();
        jest.spyOn(downloadJobs, "complete").mockResolvedValueOnce([]);

        held[0].land();
        // Another writer replaces the file before the stop is seen.
        const other = `${destination()}.other`;
        fs.writeFileSync(other, "theirs");
        fs.renameSync(other, destination());

        await new Promise((r) => setTimeout(r, 100));
        expect(fs.readFileSync(destination(), "utf8")).toBe("theirs");
        expect(fs.readdirSync(path.dirname(destination()))).toEqual([path.basename(destination())]);
        await downloadJobs.cancel([{ id: (mine as { jobId: string }).jobId }]);
    });
});
