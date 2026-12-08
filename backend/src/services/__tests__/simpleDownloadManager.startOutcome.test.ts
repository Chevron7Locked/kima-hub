/**
 * `startDownload` says what happened to an album it took: started in Lidarr, held until Lidarr is back, or already
 * owned. Songs a short Soulseek attempt left go on started or already owned and stay with a held job until it resumes.
 * Real database and temp music folder; MusicBrainz and Lidarr's adapter are stubbed, except that a recorded Lidarr
 * answers when Kima asks it to stop watching an album a start left watched.
 */

import { prisma } from "../../utils/db";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { JOB_GONE } from "../downloads/failureReason";
import { lidarrService, AcquisitionError, AcquisitionErrorType } from "../lidarr";
import { musicBrainzService } from "../musicbrainz";
import { sourcePauseController } from "../sourcePauseController";
import { NOT_LIDARR } from "../lidarrClient";
import { AxiosError } from "axios";
import * as downloadJobs from "../downloads/jobs";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { config, useMusicFolder } from "../../config";
import fs from "fs";
import os from "os";
import path from "path";
import { UNEXPECTED_FAILURE } from "../downloads/failureReason";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { queueCleaner } from "../../jobs/queueCleaner";
import { importQueue } from "../../workers/queues";
import { closeQueue } from "../../__tests__/helpers/closeQueue";

const USER = "sdm_outcome_user";
const OTHER = "sdm_outcome_other";
const USERS = [USER, OTHER];
const MBID = "d0484284-1ee7-4157-951a-50f003cbcfb4";

const job = (id: string, data: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            id,
            userId: USER,
            subject: "Brad Sucks - Guess Who’s a Mess",
            type: "album",
            status: "pending",
            targetMbid: MBID,
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess" },
            ...data,
        },
    });
const start = (id: string) => simpleDownloadManager.startDownload(id, "Brad Sucks", "Guess Who’s a Mess", MBID);
const row = (id: string) => prisma.downloadJob.findUniqueOrThrow({ where: { id } });
const addAlbum = () => jest.spyOn(lidarrService, "addAlbum");

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: USERS } } });
    for (const id of USERS) {
        await prisma.user.create({ data: { id, username: id, passwordHash: "x", role: "user", tokenVersion: 0 } });
    }
});

beforeEach(() => {
    jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue({ kind: "absent" } as any);
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: { in: USERS } } });
    await prisma.lidarrReleaseOwed.deleteMany({ where: { mbids: { has: MBID } } });
});

afterAll(async () => {
    await closeQueue(importQueue);
    await prisma.user.deleteMany({ where: { id: { in: USERS } } });
    await closeEngineConnections();
});

it("says started when Lidarr takes the album", async () => {
    await job("sdm_out_started");
    addAlbum().mockResolvedValue({ album: { id: 7, foreignAlbumId: MBID } as any });

    expect(await start("sdm_out_started")).toMatchObject({ success: true, outcome: "started" });
    expect((await row("sdm_out_started")).status).toBe("processing");
});

it("says started when it joins the download another job already has running", async () => {
    await job("sdm_out_running", { userId: OTHER, status: "processing", lidarrAlbumId: 7 });
    await job("sdm_out_joined");
    const add = addAlbum();

    expect(await start("sdm_out_joined")).toMatchObject({ success: true, outcome: "started" });
    expect(add).not.toHaveBeenCalled();
});

it("keeps when Lidarr's search began beside its command id, and a job joining that download keeps both", async () => {
    const began = new Date("2026-12-06T10:00:00.000Z");
    await job("sdm_out_search");
    addAlbum().mockResolvedValue({ album: { id: 7, foreignAlbumId: MBID } as any, searchCommandId: 41, searchStartedAt: began });

    await start("sdm_out_search");
    expect((await row("sdm_out_search")).metadata).toMatchObject({ searchCommandId: 41, searchStartedAt: began.toISOString() });

    await job("sdm_out_search_joined", { userId: OTHER });
    await start("sdm_out_search_joined");
    expect((await row("sdm_out_search_joined")).metadata).toMatchObject({ searchCommandId: 41, searchStartedAt: began.toISOString() });
});

it("says held when Lidarr cannot be reached, leaving the job waiting", async () => {
    await job("sdm_out_held");
    jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
    addAlbum().mockRejectedValue(
        new AcquisitionError("Lidarr is paused", AcquisitionErrorType.LIDARR_UNAVAILABLE, true)
    );

    expect(await start("sdm_out_held")).toMatchObject({ success: true, outcome: "held" });
    expect(await row("sdm_out_held")).toMatchObject({
        status: "pending",
        metadata: expect.objectContaining({ waitingForLidarr: true }),
    });
});

it("shows why a held job waits in its status text", async () => {
    await job("sdm_out_held_why");
    jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
    addAlbum().mockRejectedValue(
        new AcquisitionError("Lidarr unavailable (HTTP 503)", AcquisitionErrorType.LIDARR_UNAVAILABLE, true)
    );

    await start("sdm_out_held_why");

    expect((await row("sdm_out_held_why")).metadata).toMatchObject({
        statusText: "Waiting for Lidarr: Lidarr unavailable (HTTP 503)",
    });
});

it("reads Lidarr not answering, not failed to start, when a start fails because Lidarr is down", async () => {
    await job("sdm_out_down_failed");
    // A pause ends the retries at once; the failed start is not a hold because Soulseek is next.
    jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
    addAlbum().mockRejectedValue(
        new AcquisitionError("Lidarr unavailable (HTTP 503)", AcquisitionErrorType.LIDARR_UNAVAILABLE, true)
    );

    await simpleDownloadManager.startDownload(
        "sdm_out_down_failed", "Brad Sucks", "Guess Who’s a Mess", MBID, false, { soulseekNext: true }
    );

    expect((await row("sdm_out_down_failed")).metadata).toMatchObject({ statusText: "Lidarr not answering" });
});

describe("an address that answers but is not Lidarr", () => {
    const NOT_AS_LIDARR = "Lidarr unavailable: The address answered 502, but not as Lidarr";
    // The real `addAlbum` runs against a client every call of which is refused as not Lidarr's.
    const notLidarr = (fault: AxiosError, paused: boolean) => {
        const refused = () => Promise.reject(fault);
        jest.spyOn(lidarrService as any, "requireClient").mockResolvedValue({ get: refused, post: refused, put: refused });
        // `addAlbum` asks once before it calls Lidarr; its retries ask again, and a pause stops them.
        return jest.spyOn(sourcePauseController, "isPaused").mockResolvedValueOnce(false).mockResolvedValue(paused);
    };
    const badGateway = () => new AxiosError("The address answered 502, but not as Lidarr", NOT_LIDARR);
    const wrongKey = () =>
        Object.assign(new AxiosError("The address answered 401: check the Lidarr API key", NOT_LIDARR), { keyRefused: true });

    it("is held as an outage is, when it answered 502", async () => {
        await job("sdm_wrong_held");
        notLidarr(badGateway(), true);

        expect(await start("sdm_wrong_held")).toMatchObject({ success: true, outcome: "held" });
    });

    it("fails a start with the address's own words as its reason, when it answered 502", async () => {
        await job("sdm_wrong_failed");
        notLidarr(badGateway(), true);
        const failed = await simpleDownloadManager.startDownload(
            "sdm_wrong_failed", "Brad Sucks", "Guess Who’s a Mess", MBID, false, { soulseekNext: true }
        );
        expect(failed).toMatchObject({ success: false, error: NOT_AS_LIDARR, errorType: AcquisitionErrorType.LIDARR_UNAVAILABLE });
        expect(await row("sdm_wrong_failed")).toMatchObject({ status: "failed" });
    });

    it("fails a start at once when it refused the API key: not held, not retried, and Soulseek is next", async () => {
        await job("sdm_key_refused");
        const asked = notLidarr(wrongKey(), false);
        const failed = await simpleDownloadManager.startDownload(
            "sdm_key_refused", "Brad Sucks", "Guess Who’s a Mess", MBID, false, { soulseekNext: true }
        );

        expect(failed).toMatchObject({
            success: false, error: "Lidarr refused the API key", errorType: AcquisitionErrorType.LIDARR_KEY_REFUSED,
        });
        expect(failed).not.toHaveProperty("outcome");
        expect(asked).toHaveBeenCalledTimes(1);
        expect(await row("sdm_key_refused")).toMatchObject({
            status: "failed", error: "Lidarr refused the API key",
            metadata: expect.objectContaining({ statusText: "Lidarr refused the API key" }),
        });
    });

    it("fails the job when it refused the API key and no Soulseek follows, rather than holding it", async () => {
        await job("sdm_key_refused_alone");
        notLidarr(wrongKey(), false);

        expect(await start("sdm_key_refused_alone")).toMatchObject({ success: false, error: "Lidarr refused the API key" });
        expect(await row("sdm_key_refused_alone")).toMatchObject({ status: "failed" });
    });
});

it("says already owned when Lidarr has the whole album, completing the job", async () => {
    await job("sdm_out_owned");
    addAlbum().mockRejectedValue(
        new AcquisitionError("Already in Lidarr: all 12 tracks", AcquisitionErrorType.ALREADY_OWNED, false)
    );

    expect(await start("sdm_out_owned")).toMatchObject({ success: true, outcome: "alreadyOwned" });
    expect((await row("sdm_out_owned")).status).toBe("completed");
});

it("says nothing was held for a job cancelled before Lidarr was found down", async () => {
    await job("sdm_out_cancelled_held", { status: "failed", error: "Cancelled by user" });
    jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
    addAlbum().mockRejectedValue(
        new AcquisitionError("Lidarr is paused", AcquisitionErrorType.LIDARR_UNAVAILABLE, true)
    );

    const result = await start("sdm_out_cancelled_held");

    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("outcome");
    expect(await row("sdm_out_cancelled_held")).toMatchObject({ status: "failed", error: "Cancelled by user" });
});

it("says nothing is owned for a job cancelled before Lidarr answered that it has the album", async () => {
    await job("sdm_out_cancelled_owned", { status: "failed", error: "Cancelled by user" });
    addAlbum().mockRejectedValue(
        new AcquisitionError("Already in Lidarr: all 12 tracks", AcquisitionErrorType.ALREADY_OWNED, false)
    );

    const result = await start("sdm_out_cancelled_owned");

    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("outcome");
    expect(await row("sdm_out_cancelled_owned")).toMatchObject({ status: "failed", error: "Cancelled by user" });
});

it("gives no outcome when the download cannot start", async () => {
    await job("sdm_out_refused");
    addAlbum().mockResolvedValue(null);

    const result = await start("sdm_out_refused");

    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("outcome");
});

it("says nothing started for a job cancelled before Lidarr took the album", async () => {
    await job("sdm_out_cancelled", { status: "failed", error: "Cancelled by user" });
    addAlbum().mockResolvedValue({ album: { id: 7, foreignAlbumId: MBID } as any });

    const result = await start("sdm_out_cancelled");

    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("outcome");
    expect(await row("sdm_out_cancelled")).toMatchObject({ status: "failed", error: "Cancelled by user" });
});

it("says nothing started for a cancelled job that would join another job's download", async () => {
    await job("sdm_out_running2", { userId: OTHER, status: "processing", lidarrAlbumId: 7 });
    await job("sdm_out_cancelled2", { status: "failed", error: "Cancelled by user" });

    const result = await start("sdm_out_cancelled2");

    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("outcome");
});

describe("a job removed while Lidarr answers", () => {
    const removedThen = (id: string, answer: () => never | Promise<never> | Promise<null>) =>
        addAlbum().mockImplementation(async () => {
            await prisma.downloadJob.delete({ where: { id } });
            return answer() as any;
        });
    const expectGone = (result: Awaited<ReturnType<typeof start>>) => {
        expect(result).toEqual({ success: false, error: JOB_GONE });
    };

    it("answers gone, not already owned, and keeps a short attempt's songs", async () => {
        await job("sdm_gone_owned");
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "sdm-gone-"));
        const startFolder = config.music.musicPath;
        useMusicFolder(folder);
        try {
            const file = path.join(folder, "01 One.flac");
            fs.writeFileSync(file, "x");
            removedThen("sdm_gone_owned", () => {
                throw new AcquisitionError("Already in Lidarr: all 12 tracks", AcquisitionErrorType.ALREADY_OWNED, false);
            });

            expectGone(await simpleDownloadManager.startDownload(
                "sdm_gone_owned", "Brad Sucks", "Guess Who’s a Mess", MBID, false, { partialFiles: [file] }
            ));
            expect(fs.existsSync(file)).toBe(true);
        } finally {
            useMusicFolder(startFolder);
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });

    it("answers gone, not Lidarr unavailable, and holds nothing", async () => {
        await job("sdm_gone_down");
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
        const hold = jest.spyOn(downloadJobs, "hold");
        removedThen("sdm_gone_down", () => {
            throw new AcquisitionError("Lidarr unavailable: ECONNREFUSED", AcquisitionErrorType.LIDARR_UNAVAILABLE, true);
        });

        expectGone(await start("sdm_gone_down"));
        expect(hold).not.toHaveBeenCalled();
    });

    it.each([
        ["not found", () => Promise.resolve(null)],
        ["no releases", () => {
            throw new AcquisitionError("No releases", AcquisitionErrorType.NO_RELEASES_AVAILABLE, false);
        }],
    ])("answers gone, not Lidarr's refusal (%s)", async (_label, answer) => {
        await job("sdm_gone_refused");
        const fail = jest.spyOn(downloadJobs, "fail");
        removedThen("sdm_gone_refused", answer as any);

        expectGone(await start("sdm_gone_refused"));
        expect(fail).not.toHaveBeenCalled();
    });
});

describe("a job cancelled while Lidarr answers", () => {
    it("answers gone and leaves the cancel's error", async () => {
        await job("sdm_cancelled_refused");
        addAlbum().mockImplementation(async () => {
            await prisma.downloadJob.update({
                where: { id: "sdm_cancelled_refused" }, data: { status: "failed", error: "Cancelled by user" },
            });
            throw new AcquisitionError("No releases", AcquisitionErrorType.NO_RELEASES_AVAILABLE, false);
        });

        expect(await start("sdm_cancelled_refused")).toEqual({ success: false, error: JOB_GONE });
        const row = await prisma.downloadJob.findUnique({ where: { id: "sdm_cancelled_refused" } });
        expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
    });
});

it("stops Lidarr watching the album when the started job cannot be written, and fails the job", async () => {
    await job("sdm_out_unwritten");
    addAlbum().mockResolvedValue({ album: { id: 7, foreignAlbumId: MBID } as any });
    jest.spyOn(downloadJobs, "start").mockRejectedValue(new Error("database went away"));
    const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);

    expect(await start("sdm_out_unwritten")).toMatchObject({ success: false, error: UNEXPECTED_FAILURE });
    expect(unmonitor).toHaveBeenCalledWith(7, expect.objectContaining({ silent: false }));
    expect(await row("sdm_out_unwritten")).toMatchObject({ status: "failed", error: UNEXPECTED_FAILURE });
});

describe("a start Lidarr took the album for and then failed", () => {
    const tookThenFailed = () =>
        addAlbum().mockRejectedValue(
            Object.assign(new AcquisitionError("No releases", AcquisitionErrorType.NO_RELEASES_AVAILABLE, false), {
                lidarrAlbumId: 7,
            })
        );

    it("stops Lidarr watching the album and fails the job", async () => {
        await job("sdm_took_failed");
        const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        tookThenFailed();

        expect(await start("sdm_took_failed")).toMatchObject({ success: false, error: "No releases" });
        expect(unmonitor).toHaveBeenCalledWith(7, expect.objectContaining({ silent: false }));
        expect(await row("sdm_took_failed")).toMatchObject({ status: "failed", error: "No releases" });
    });

    it("leaves the album watched when another active job wants it", async () => {
        await job("sdm_took_failed_shared");
        await job("sdm_took_other", { userId: OTHER, targetMbid: null, status: "processing", lidarrAlbumId: 7 });
        const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        tookThenFailed();

        expect(await start("sdm_took_failed_shared")).toMatchObject({ success: false });
        expect(unmonitor).not.toHaveBeenCalled();
    });
});

describe("a job cancelled while Lidarr adds its album", () => {
    const cancelledThen = (id: string, also?: () => Promise<unknown>) =>
        addAlbum().mockImplementation(async () => {
            await downloadJobs.cancel([await row(id)]);
            await also?.();
            return { album: { id: 7, foreignAlbumId: MBID } } as any;
        });

    it("stops Lidarr watching the album no other job wants", async () => {
        await job("sdm_add_cancelled");
        const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        cancelledThen("sdm_add_cancelled");

        expect(await start("sdm_add_cancelled")).toEqual({ success: false, error: JOB_GONE });
        expect(unmonitor).toHaveBeenCalledWith(7, expect.objectContaining({ silent: false }));
    });

    it("leaves the album watched when another active job wants it", async () => {
        await job("sdm_add_cancelled_shared");
        const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        cancelledThen("sdm_add_cancelled_shared", () =>
            job("sdm_add_other", { userId: OTHER, targetMbid: null, status: "processing", lidarrAlbumId: 7 })
        );

        expect(await start("sdm_add_cancelled_shared")).toEqual({ success: false, error: JOB_GONE });
        expect(unmonitor).not.toHaveBeenCalled();
    });

    it("leaves the album watched while another job for it is still being added", async () => {
        await job("sdm_add_cancelled_racing");
        const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        cancelledThen("sdm_add_cancelled_racing", () => job("sdm_add_racing", { userId: OTHER }));

        expect(await start("sdm_add_cancelled_racing")).toEqual({ success: false, error: JOB_GONE });
        expect(unmonitor).not.toHaveBeenCalled();
    });

    it.each([
        ["finds nothing", AcquisitionErrorType.NO_RELEASES_AVAILABLE],
        ["drops out", AcquisitionErrorType.LIDARR_UNAVAILABLE],
    ])("stops Lidarr watching the album it took when its search then %s", async (_label, type) => {
        await job("sdm_add_cancelled_failed");
        const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        // Paused, so an outage is not retried.
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
        addAlbum().mockImplementation(async () => {
            await downloadJobs.cancel([await row("sdm_add_cancelled_failed")]);
            throw Object.assign(new AcquisitionError("Lidarr gave up", type, true), { lidarrAlbumId: 7 });
        });

        expect(await start("sdm_add_cancelled_failed")).toEqual({ success: false, error: JOB_GONE });
        expect(unmonitor).toHaveBeenCalledWith(7, expect.objectContaining({ silent: false }));
    });

    it("stops Lidarr watching the album an earlier try took, when the retry fails before reaching it", async () => {
        await job("sdm_add_cancelled_retry");
        const unmonitor = jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(false);
        addAlbum()
            .mockImplementationOnce(async () => {
                await downloadJobs.cancel([await row("sdm_add_cancelled_retry")]);
                throw Object.assign(
                    new AcquisitionError("Lidarr unavailable", AcquisitionErrorType.LIDARR_UNAVAILABLE, true),
                    { lidarrAlbumId: 7 }
                );
            })
            .mockRejectedValueOnce(new Error("Server error"));

        expect(await start("sdm_add_cancelled_retry")).toEqual({ success: false, error: JOB_GONE });
        expect(unmonitor).toHaveBeenCalledWith(7, expect.objectContaining({ silent: false }));
    }, 15_000);

    it("still answers gone when Lidarr will not stop watching", async () => {
        await job("sdm_add_cancelled_down");
        jest.spyOn(lidarrService, "unmonitorAlbum").mockRejectedValue(new Error("ECONNREFUSED"));
        cancelledThen("sdm_add_cancelled_down");

        expect(await start("sdm_add_cancelled_down")).toEqual({ success: false, error: JOB_GONE });
    });
});

describe("an album a start set Lidarr watching, that Lidarr will not stop watching", () => {
    const { replay, unmonitored } = useLidarrCancelScenario();
    const owed = () => prisma.lidarrReleaseOwed.findMany({ where: { mbids: { has: MBID } } });
    const tookAlbum = () => addAlbum().mockResolvedValue({ album: { id: 7, foreignAlbumId: MBID } as any });
    const tookThenFailed = (before: () => Promise<unknown> = async () => undefined) =>
        addAlbum().mockImplementation(async () => {
            await before();
            throw Object.assign(new AcquisitionError("No releases", AcquisitionErrorType.NO_RELEASES_AVAILABLE, false), {
                lidarrAlbumId: 7,
            });
        });

    const addedWhile = (id: string, meanwhile: (job: downloadJobs.JobRef) => Promise<unknown>) =>
        addAlbum().mockImplementation(async () => {
            await meanwhile(await row(id));
            return { album: { id: 7, foreignAlbumId: MBID } } as any;
        });
    const cancelled = async (id: string) => expect(downloadJobs.isCancelled(await row(id))).toBe(true);
    const gaveUp = (job: downloadJobs.JobRef) => downloadJobs.fallBack([job], { reason: "Lidarr gave up" }, prisma);

    const gone = { success: false };
    // Each row arranges its fault and answers a check that the start reached it; then what the start answers.
    it.each<[string, (id: string) => () => Promise<unknown> | void, object?]>([
        ["the started job cannot be written", () => {
            tookAlbum();
            const write = jest.spyOn(downloadJobs, "start").mockRejectedValue(new Error("database went away"));
            return () => expect(write).toHaveBeenCalled();
        }],
        ["the job was cancelled while Lidarr added it", (id) => {
            addedWhile(id, (j) => downloadJobs.cancel([j]));
            return () => cancelled(id);
        }],
        ["Lidarr gave up on the job while Lidarr added it", (id) => {
            addedWhile(id, gaveUp);
            return async () => expect(downloadJobs.lidarrGaveUpOn(await row(id))).toBe(true);
        }, { success: true, outcome: "carriedOn" }],
        ["the search then failed", () => {
            const add = tookThenFailed();
            return () => expect(add).toHaveBeenCalled();
        }],
        ["the job was cancelled before the search failed", (id) => {
            tookThenFailed(async () => downloadJobs.cancel([await row(id)]));
            return () => cancelled(id);
        }],
    ])("is owed when %s, and let go on the next stuck-work pass", async (_label, arrange, answer = gone) => {
        await job("sdm_owed_release");
        replay().refuse("PUT", "/api/v1/album/monitor");
        replay().refuse("GET", "/api/v1/album/7"); // nor says whether it still has the album
        const reached = arrange("sdm_owed_release");

        expect(await start("sdm_owed_release")).toMatchObject(answer);
        await reached();
        expect(unmonitored()).toEqual([[7]]);
        expect(await owed()).toEqual([expect.objectContaining({ lidarrAlbumId: 7, lidarrRef: null, mbids: [MBID] })]);

        replay().allow();
        // Past the minute a record waits before the stuck-work check pays it.
        await prisma.lidarrReleaseOwed.updateMany({ where: { mbids: { has: MBID } }, data: { createdAt: new Date(Date.now() - 120_000) } });
        await queueCleaner.recoverStuckWork();

        expect(unmonitored()).toEqual([[7], [7]]);
        expect(await owed()).toEqual([]);
    });

    it("is let go at once, answering carried on, when Lidarr gave up on the job while Lidarr added it", async () => {
        await job("sdm_owed_gave_up");
        addedWhile("sdm_owed_gave_up", gaveUp);

        expect(await start("sdm_owed_gave_up")).toEqual({ success: true, outcome: "carriedOn" });
        expect(unmonitored()).toEqual([[7]]);
        expect(await owed()).toEqual([]);
        expect(await row("sdm_owed_gave_up")).toMatchObject({ lidarrAlbumId: null, correlationId: null });
    });

    it.each([
        ["Lidarr's search then failed", AcquisitionErrorType.NO_RELEASES_AVAILABLE],
        ["Lidarr then dropped out", AcquisitionErrorType.LIDARR_UNAVAILABLE],
    ])("leaves Soulseek's job running, answering carried on, when Lidarr gave up on it and %s", async (_label, type) => {
        await job("sdm_owed_gave_up_failed");
        // Paused, so an outage is not retried.
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
        addAlbum().mockImplementation(async () => {
            await gaveUp(await row("sdm_owed_gave_up_failed"));
            throw Object.assign(new AcquisitionError("Lidarr gave up", type, false), { lidarrAlbumId: 7 });
        });

        expect(await start("sdm_owed_gave_up_failed")).toEqual({ success: true, outcome: "carriedOn" });
        expect(unmonitored()).toEqual([[7]]);
        expect(await row("sdm_owed_gave_up_failed")).toMatchObject({
            status: "processing",
            metadata: expect.objectContaining({ currentSource: "soulseek" }),
        });
    });

    it("stays on a job held after Lidarr was set watching it, so cancelling the held job lets it go", async () => {
        await job("sdm_held_watched");
        // Paused, so an outage is not retried.
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
        addAlbum().mockRejectedValue(
            Object.assign(new AcquisitionError("Lidarr unavailable", AcquisitionErrorType.LIDARR_UNAVAILABLE, true), {
                lidarrAlbumId: 7,
            })
        );

        expect(await start("sdm_held_watched")).toEqual({ success: true, outcome: "held" });
        expect(unmonitored()).toEqual([]);
        expect(await row("sdm_held_watched")).toMatchObject({ status: "pending", lidarrAlbumId: 7 });

        await simpleDownloadManager.stopAtLidarr([await row("sdm_held_watched")], { reason: "Cancelled", remove: false });
        expect(unmonitored()).toEqual([[7]]);
        await cancelled("sdm_held_watched");
    });

    it("lets go of the album a held job kept when its resumed start then fails", async () => {
        await job("sdm_held_failed", { lidarrAlbumId: 7 });
        addAlbum().mockRejectedValue(new AcquisitionError("No releases", AcquisitionErrorType.NO_RELEASES_AVAILABLE, false));

        expect(await start("sdm_held_failed")).toMatchObject({ success: false });
        expect(unmonitored()).toEqual([[7]]);
        expect(await row("sdm_held_failed")).toMatchObject({ status: "failed" });
    });

    it("is not owed when Lidarr lets go", async () => {
        await job("sdm_owed_none");
        tookThenFailed();

        expect(await start("sdm_owed_none")).toMatchObject({ success: false });
        expect(unmonitored()).toEqual([[7]]);
        expect(await owed()).toEqual([]);
    });
});

describe("songs a short Soulseek attempt left", () => {
    let folder: string;
    const startFolder = config.music.musicPath;
    const landed = () => {
        const album = path.join(folder, "Brad Sucks", "Guess Who's a Mess");
        fs.mkdirSync(album, { recursive: true });
        const file = path.join(album, "01 One.flac");
        fs.writeFileSync(file, "x");
        return file;
    };
    const startWith = (id: string, partialFiles: string[]) =>
        simpleDownloadManager.startDownload(id, "Brad Sucks", "Guess Who’s a Mess", MBID, false, { partialFiles });
    const lidarrStarts = () => addAlbum().mockResolvedValue({ album: { id: 7, foreignAlbumId: MBID } as any });
    const lidarrDown = () => {
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
        return addAlbum().mockRejectedValue(
            new AcquisitionError("Lidarr is paused", AcquisitionErrorType.LIDARR_UNAVAILABLE, true)
        );
    };

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "sdm-partial-"));
        useMusicFolder(folder);
    });
    afterEach(() => {
        useMusicFolder(startFolder);
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it("are removed with the folders they leave empty once Lidarr starts the whole album", async () => {
        await job("sdm_part_started");
        const file = landed();
        lidarrStarts();

        await startWith("sdm_part_started", [file]);

        expect(fs.readdirSync(folder)).toEqual([]);
    });

    it("are removed when Lidarr already owns the album", async () => {
        await job("sdm_part_owned");
        const file = landed();
        addAlbum().mockRejectedValue(
            new AcquisitionError("Already in Lidarr: all 12 tracks", AcquisitionErrorType.ALREADY_OWNED, false)
        );

        await startWith("sdm_part_owned", [file]);

        expect(fs.existsSync(file)).toBe(false);
    });

    it("stay with a job cancelled before Lidarr answered that it has the album", async () => {
        await job("sdm_part_cancelled_owned", { status: "failed", error: "Cancelled by user" });
        const file = landed();
        addAlbum().mockRejectedValue(
            new AcquisitionError("Already in Lidarr: all 12 tracks", AcquisitionErrorType.ALREADY_OWNED, false)
        );

        await startWith("sdm_part_cancelled_owned", [file]);

        expect(fs.existsSync(file)).toBe(true);
    });

    it("stay when Lidarr refuses the album", async () => {
        await job("sdm_part_refused");
        const file = landed();
        addAlbum().mockResolvedValue(null);

        await startWith("sdm_part_refused", [file]);

        expect(fs.existsSync(file)).toBe(true);
    });

    it("stay with a job held for Lidarr, and go when the held job resumes and Lidarr starts", async () => {
        await job("sdm_part_held");
        const file = landed();
        lidarrDown();

        await startWith("sdm_part_held", [file]);

        expect(fs.existsSync(file)).toBe(true);
        expect((await row("sdm_part_held")).metadata).toMatchObject({ partialFiles: [file] });

        jest.restoreAllMocks();
        jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue({ kind: "absent" } as any);
        lidarrStarts();
        await simpleDownloadManager.resumeHeldDownloads();

        expect(fs.existsSync(file)).toBe(false);
        expect((await row("sdm_part_held")).metadata).not.toHaveProperty("partialFiles");
    });

    it("are removed when the job joins the download another job has running", async () => {
        await job("sdm_part_running", { userId: OTHER, status: "processing", lidarrAlbumId: 7 });
        await job("sdm_part_joined");
        const file = landed();

        await startWith("sdm_part_joined", [file]);

        expect(fs.existsSync(file)).toBe(false);
    });

    it("stay with a held job that resumes into a Lidarr still down", async () => {
        await job("sdm_part_reheld", { status: "pending", metadata: { artistName: "Brad Sucks", albumTitle: "x" } });
        const file = landed();
        lidarrDown();
        await startWith("sdm_part_reheld", [file]);

        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValueOnce(false).mockResolvedValue(true);
        await simpleDownloadManager.resumeHeldDownloads();

        expect(fs.existsSync(file)).toBe(true);
        expect((await row("sdm_part_reheld")).metadata).toMatchObject({ waitingForLidarr: true, partialFiles: [file] });
    });

    it("leave the start's answer as it is when they cannot be removed", async () => {
        await job("sdm_part_stuck");
        const file = landed();
        lidarrStarts();
        jest.spyOn(downloadJobs, "mergeMetadata").mockRejectedValue(new Error("database went away"));

        expect(await startWith("sdm_part_stuck", [file])).toMatchObject({ success: true, outcome: "started" });
        expect((await row("sdm_part_stuck")).status).toBe("processing");
    });

    it("stay on the job's record when the music folder cannot be read, for the next try", async () => {
        await job("sdm_part_unmounted");
        const file = landed();
        lidarrStarts();
        useMusicFolder(path.join(folder, "unmounted"));

        await startWith("sdm_part_unmounted", [file]);

        expect(fs.existsSync(file)).toBe(true);
        expect((await row("sdm_part_unmounted")).metadata).toMatchObject({ partialFiles: [file] });
    });

    it("leave on the job's record only the file that could not be removed", async () => {
        await job("sdm_part_one_stuck");
        const removed = landed();
        const stuck = path.join(folder, "Brad Sucks", "Guess Who's a Mess", "02 Two.flac");
        fs.writeFileSync(stuck, "x");
        lidarrStarts();
        const rm = fs.promises.rm.bind(fs.promises);
        const stuckReal = fs.realpathSync(stuck);
        jest.spyOn(fs.promises, "rm").mockImplementation((target, options) =>
            String(target) === stuckReal ? Promise.reject(new Error("EROFS: read-only file system")) : rm(target, options)
        );

        await startWith("sdm_part_one_stuck", [removed, stuck]);

        expect(fs.existsSync(removed)).toBe(false);
        expect((await row("sdm_part_one_stuck")).metadata).toMatchObject({ partialFiles: [stuck] });
    });

    it("leave the job's record once each is removed, already gone or outside the music folder", async () => {
        await job("sdm_part_all_handled", {
            metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess", partialFiles: ["kept before"] },
        });
        const outside = path.join(os.tmpdir(), `sdm-handled-${process.pid}.flac`);
        fs.writeFileSync(outside, "x");
        lidarrStarts();

        await startWith("sdm_part_all_handled", [landed(), path.join(folder, "Gone", "01.flac"), outside]);

        expect((await row("sdm_part_all_handled")).metadata).not.toHaveProperty("partialFiles");
        fs.rmSync(outside, { force: true });
    });

    it("never include a file outside the music folder", async () => {
        await job("sdm_part_outside");
        const outside = path.join(os.tmpdir(), `sdm-outside-${process.pid}.flac`);
        fs.writeFileSync(outside, "x");
        lidarrStarts();

        await startWith("sdm_part_outside", [landed(), outside]);

        expect(fs.existsSync(outside)).toBe(true);
        fs.rmSync(outside, { force: true });
    });
});

describe("resuming held downloads", () => {
    const held = {
        status: "pending",
        metadata: { artistName: "Brad Sucks", albumTitle: "Guess Who’s a Mess", waitingForLidarr: true },
    };

    it("counts only downloads Lidarr started, and stops when Lidarr is down again", async () => {
        await job("sdm_resume_a", held);
        await job("sdm_resume_b", { ...held, userId: OTHER });
        jest.spyOn(sourcePauseController, "isPaused")
            .mockResolvedValueOnce(false) // resuming the first job
            .mockResolvedValueOnce(true) // its start is not retried
            .mockResolvedValue(false);
        const add = addAlbum().mockRejectedValue(
            new AcquisitionError("Lidarr unavailable: ECONNREFUSED", AcquisitionErrorType.LIDARR_UNAVAILABLE, true)
        );

        expect(await simpleDownloadManager.resumeHeldDownloads()).toBe(0);
        expect(add).toHaveBeenCalledTimes(1);
    });

    it("does not count a download Soulseek carries on because Lidarr gave up on it meanwhile", async () => {
        await job("sdm_resume_gave_up", held);
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(false);
        jest.spyOn(lidarrService, "unmonitorAlbum").mockResolvedValue(true);
        addAlbum().mockImplementation(async () => {
            await downloadJobs.fallBack([await row("sdm_resume_gave_up")], { reason: "Lidarr gave up" }, prisma);
            return { album: { id: 7, foreignAlbumId: MBID } } as any;
        });

        expect(await simpleDownloadManager.resumeHeldDownloads()).toBe(0);
        expect(downloadJobs.lidarrGaveUpOn(await row("sdm_resume_gave_up"))).toBe(true);
    });

    it("counts the downloads Lidarr started", async () => {
        await job("sdm_resume_c", held);
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(false);
        addAlbum().mockResolvedValue({ album: { id: 7, foreignAlbumId: MBID } as any });

        expect(await simpleDownloadManager.resumeHeldDownloads()).toBe(1);
    });
});
