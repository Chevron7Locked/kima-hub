/**
 * A job that comes to want an album while Kima lets it go at Lidarr keeps it watched: once the unmonitor is answered,
 * the release counts the jobs that want the album again and sets Lidarr watching it for them. Real database; Lidarr
 * 3.1.6.5079 answers as recorded in `monitor-watch-again` (2026-12-05): the unmonitor, then the watch, of album 1.
 * A retried owed record whose album a job wants gets the same watch (its unmonitor may have landed late).
 */
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { simpleDownloadManager } from "../simpleDownloadManager";
import * as downloadJobs from "../downloads/jobs";
import { useLidarr, useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { loadScenario, startLidarrReplay, type LidarrReplay } from "../../__tests__/helpers/lidarrReplay";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

jest.setTimeout(30_000);

const USER = "zz-watch-again-user";
const ALBUM = 1;
const MBID = "mbid-watch-again";
const REASON = "Already in the library";
const DOWNLOAD = "download-watch-again";
let lidarr: LidarrReplay;
let warn: jest.SpyInstance;

const job = (status: string, extra: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({ data: { userId: USER, subject: "Album", type: "album", status, metadata: {}, ...extra } });
// Each monitor request, as the `monitored` value it carried.
const monitorWrites = () =>
    lidarr.asked.filter((a) => a.method === "PUT" && a.path === "/api/v1/album/monitor").map((a) => (a.body as any).monitored);
// Runs `first` while Lidarr answers the first monitor request (the release's unmonitor), `later` on every one after.
const onMonitorRequests = (first: () => Promise<unknown>, later: () => void = () => undefined) => {
    let calls = 0;
    lidarr.whileAsked("PUT", "/api/v1/album/monitor", async () => {
        if (++calls === 1) await first();
        else later();
    });
};
const owed = () => prisma.lidarrReleaseOwed.findMany({ where: { lidarrAlbumId: ALBUM } });

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(async () => {
    warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    lidarr = await startLidarrReplay(loadScenario("monitor-watch-again"));
    lidarr.replay(Infinity);
    await useLidarr(lidarr.url);
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    await lidarr.close();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.lidarrReleaseOwed.deleteMany({ where: { OR: [{ lidarrAlbumId: ALBUM }, { lidarrRef: DOWNLOAD }] } });
});

afterAll(async () => {
    await useNoLidarr();
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe("a library check's release of an album Lidarr kept", () => {
    const kept = () => job("pending", { lidarrAlbumId: ALBUM, targetMbid: MBID, metadata: { waitingForLidarr: true } });

    it.each([
        ["by its MusicBrainz id, still being added", { status: "pending", targetMbid: MBID }],
        ["by its Lidarr album id", { status: "processing", lidarrAlbumId: ALBUM }],
    ])("watches the album again for a job that wanted it while Lidarr was unmonitoring it, %s", async (_label, wants) => {
        const settled = await kept();
        onMonitorRequests(() => job(wants.status, wants));

        await simpleDownloadManager.completeFromLibrary([settled], REASON);

        expect(monitorWrites()).toEqual([false, true]);
        expect(lidarr.asked.at(-1)?.body).toEqual({ albumIds: [ALBUM], monitored: true });
        expect(await owed()).toEqual([]);
    });

    it("sends no watch when no job wants the album after its unmonitor", async () => {
        const settled = await kept();

        await simpleDownloadManager.completeFromLibrary([settled], REASON);

        expect(monitorWrites()).toEqual([false]);
    });

    it("sends no watch for a job Soulseek carries that wanted the album meanwhile", async () => {
        const settled = await kept();
        onMonitorRequests(() => job("processing", { targetMbid: MBID, metadata: { currentSource: "soulseek" } }));

        await simpleDownloadManager.completeFromLibrary([settled], REASON);

        expect(monitorWrites()).toEqual([false]);
    });

    it("logs a watch Lidarr refuses, and owes nothing: the album was let go and now belongs to the job", async () => {
        const settled = await kept();
        // The unmonitor goes through with a job created meanwhile; the watch that follows is refused.
        onMonitorRequests(
            () => job("pending", { targetMbid: MBID }),
            () => lidarr.refuse("PUT", "/api/v1/album/monitor")
        );

        await simpleDownloadManager.completeFromLibrary([settled], REASON);

        expect(monitorWrites()).toEqual([false, true]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`watch album ${ALBUM} again`));
        expect(await owed()).toEqual([]);
    });
});

it("sends no watch for the jobs a stop lets go of, though they are still active when it reads again", async () => {
    const stopping = await job("processing", { lidarrAlbumId: ALBUM, targetMbid: MBID });

    const { letGo, held } = await simpleDownloadManager.stopAtLidarr([stopping], { reason: "Cancelled by user", remove: false });

    expect(letGo.map((j) => j.id)).toEqual([stopping.id]);
    expect(held).toEqual([]);
    expect(monitorWrites()).toEqual([false]);
});

describe("a release owed for an album, retried", () => {
    const owe = (extra: Record<string, unknown> = {}) =>
        prisma.lidarrReleaseOwed.create({
            data: { lidarrAlbumId: ALBUM, mbids: [MBID], reason: REASON, createdAt: new Date(Date.now() - 5 * 60_000), ...extra },
        });
    const anyMonitorRequest = () => lidarr.asked.filter((a) => a.path === "/api/v1/album/monitor");

    it.each([
        ["by its Lidarr album id", { status: "processing", lidarrAlbumId: ALBUM }],
        ["by its MusicBrainz id, still being added", { status: "pending", targetMbid: MBID }],
    ])("sets Lidarr watching the album again before dropping the record of a job that wants it, %s", async (_label, wants) => {
        // The unmonitor that timed out may have landed after this job's add watched the album.
        await owe();
        await job(wants.status, wants);

        expect(await simpleDownloadManager.retryReleasesOwed()).toBe(1);

        expect(monitorWrites()).toEqual([true]);
        expect(lidarr.asked.at(-1)?.body).toEqual({ albumIds: [ALBUM], monitored: true });
        expect(await owed()).toEqual([]);
    });

    it("lets the album go, with no watch, when no job wants it", async () => {
        await owe();

        expect(await simpleDownloadManager.retryReleasesOwed()).toBe(1);

        expect(monitorWrites()).toEqual([false]);
        expect(await owed()).toEqual([]);
    });

    it("sends no watch for an album only a job Soulseek carries wants", async () => {
        await owe();
        await job("processing", { lidarrAlbumId: ALBUM, metadata: { currentSource: "soulseek" } });

        await simpleDownloadManager.retryReleasesOwed();

        expect(monitorWrites()).toEqual([false]);
    });

    it("sends no watch for a record of a download alone that a job wants", async () => {
        const record = await owe({ lidarrAlbumId: null, mbids: [], lidarrRef: DOWNLOAD });
        await job("processing", { lidarrRef: DOWNLOAD });

        expect(await simpleDownloadManager.retryReleasesOwed()).toBe(1);

        expect(anyMonitorRequest()).toEqual([]);
        expect(await prisma.lidarrReleaseOwed.findUnique({ where: { id: record.id } })).toBeNull();
    });

    // Lidarr's download queue is never asked about in these: the replay holds only the album monitor requests.
    const queueRequests = () => lidarr.asked.filter((a) => a.path.startsWith("/api/v1/queue"));

    it("lets the album go, and keeps the download, when a job wants only the download (a bundle)", async () => {
        // Job A (album 1) went to Soulseek and left this record; job B (album 2) stays with Lidarr on its download.
        await job("processing", { lidarrAlbumId: ALBUM, targetMbid: MBID, metadata: { currentSource: "soulseek" } });
        await job("processing", { lidarrRef: DOWNLOAD, lidarrAlbumId: 2, targetMbid: "mbid-watch-again-b" });
        await owe({ lidarrRef: DOWNLOAD });

        expect(await simpleDownloadManager.retryReleasesOwed()).toBe(1);

        expect(monitorWrites()).toEqual([false]);
        expect(lidarr.asked.find((a) => a.path === "/api/v1/album/monitor")?.body).toEqual({ albumIds: [ALBUM], monitored: false });
        expect(queueRequests()).toEqual([]);
        expect(await owed()).toEqual([]);
    });

    it("keeps the album watched, and the download, when one job wants both", async () => {
        await owe({ lidarrRef: DOWNLOAD });
        await job("processing", { lidarrRef: DOWNLOAD, lidarrAlbumId: ALBUM, targetMbid: MBID });

        expect(await simpleDownloadManager.retryReleasesOwed()).toBe(1);

        expect(monitorWrites()).toEqual([true]);
        expect(queueRequests()).toEqual([]);
        expect(await owed()).toEqual([]);
    });
});
