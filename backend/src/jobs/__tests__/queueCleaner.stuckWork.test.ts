/**
 * Stuck work is recovered whatever the download source: with no Lidarr set up at
 * all, a Spotify import stuck scanning past its deadline is failed and a Discover
 * batch stuck past its deadline is closed. Real database.
 */

import { prisma } from "../../utils/db";
import { invalidateSystemSettingsCache } from "../../utils/systemSettings";
import * as systemSettings from "../../utils/systemSettings";
import { lidarrService } from "../../services/lidarr";
import { useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { eventBus, type SSEEvent } from "../../services/eventBus";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { queueCleaner } from "../queueCleaner";
import { notificationService } from "../../services/notificationService";
import * as downloadJobs from "../../services/downloads/jobs";
import * as scanRequest from "../../workers/scanRequest";
import { importQueue } from "../../workers/queues";
import { closeQueue } from "../../__tests__/helpers/closeQueue";
import * as jobState from "../../services/playlistImport/jobState";
import { logger } from "../../utils/logger";
import { discoverWeeklyService } from "../../services/discoverWeekly";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { useLidarrCancelScenario } from "../../__tests__/helpers/lidarrCancelScenario";
import { DELETED_ALBUM, deletedAlbumReplies } from "../../__tests__/helpers/lidarrReplay";

jest.setTimeout(30_000);

const USER = "stuck_work_user";
const OTHER_USER = "stuck_work_other_user";
const HOURS = 60 * 60 * 1000;

beforeAll(async () => {
    await prisma.systemSettings.upsert({
        where: { id: "default" },
        create: { id: "default", lidarrEnabled: false, lidarrUrl: null, lidarrApiKey: null },
        update: { lidarrEnabled: false, lidarrUrl: null, lidarrApiKey: null },
    });
    invalidateSystemSettingsCache();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await closeQueue(importQueue);
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

it("fails a Spotify import left scanning past its deadline, with no Lidarr set up", async () => {
    const job = await prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
            status: "scanning", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
        },
    });
    await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '45 minutes' WHERE id = ${job.id}`;

    await queueCleaner.recoverStuckWork();

    expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
        status: "failed",
        error: "Scan timed out after 30 minutes",
    });
});

it("fails a scan that began 45 minutes ago although its last re-queue touched the row 15 minutes ago", async () => {
    const job = await prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
            status: "scanning", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            scanStartedAt: new Date(Date.now() - 45 * 60_000),
        },
    });
    await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '15 minutes' WHERE id = ${job.id}`;

    await queueCleaner.recoverStuckWork();

    expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
        status: "failed",
        error: "Scan timed out after 30 minutes",
    });
});

it("tells the person's import page when it fails a scan that timed out", async () => {
    const job = await prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
            status: "scanning", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
        },
    });
    await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '45 minutes' WHERE id = ${job.id}`;
    const heard: SSEEvent[] = [];
    const stop = eventBus.subscribe(USER, { send: (event) => (heard.push(event), true) });

    await queueCleaner.recoverStuckWork();
    stop();

    expect(heard).toEqual(expect.arrayContaining([
        expect.objectContaining({
            type: "import:progress",
            payload: expect.objectContaining({ jobId: job.id, status: "failed", error: "Scan timed out after 30 minutes" }),
        }),
    ]));
});

it("does not lower an import's progress, nor write to one that closed, when it asks for a new scan", async () => {
    const job = await prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
            status: "scanning", progress: 75, albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
        },
    });
    await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '15 minutes' WHERE id = ${job.id}`;
    // The scan is asked for, and the import completes while the request is made.
    const ask = jest.spyOn(scanRequest, "requestScan").mockImplementation((async () => {
        await prisma.spotifyImportJob.update({ where: { id: job.id }, data: { status: "completed", progress: 100 } });
        return { queued: true, jobId: "stub" };
    }) as never);

    await queueCleaner.recoverStuckWork();
    ask.mockRestore();

    expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "completed", progress: 100 });
    await prisma.spotifyImportJob.deleteMany({ where: { id: job.id } });
});

describe("an import left pending", () => {
    const pendingImport = async (minutesOld: number) => {
        const job = await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status: "pending", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
        await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = ${new Date(Date.now() - minutesOld * 60_000)} WHERE id = ${job.id}`;
        return job;
    };

    it("is failed once it has sat past the stale timeout, and counted as recovered", async () => {
        const job = await pendingImport(45);

        const recovered = await queueCleaner.checkStuckSpotifyImports();

        expect(recovered).toBe(1);
        expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
            status: "failed",
            error: "Import never started",
        });
        await prisma.spotifyImportJob.deleteMany({ where: { id: job.id } });
    });

    it("is left alone while the import queue still holds it, behind a long import", async () => {
        const job = await pendingImport(45);
        await importQueue.add("import", { importJobId: job.id, userId: USER, albumMbidsToDownload: [] }, { jobId: job.id, delay: 60 * 60_000 });

        const recovered = await queueCleaner.checkStuckSpotifyImports();
        await (await importQueue.getJob(job.id))?.remove();

        expect(recovered).toBe(0);
        expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("pending");
        await prisma.spotifyImportJob.deleteMany({ where: { id: job.id } });
    });

    it("does not keep the next import back when failing one throws", async () => {
        const broken = await pendingImport(45);
        const next = await pendingImport(45);
        const fail = jobState.failImportJob;
        const spy = jest.spyOn(jobState, "failImportJob").mockImplementation((id, error) =>
            id === broken.id ? Promise.reject(new Error("connection lost")) : fail(id, error));
        const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
        try {
            const recovered = await queueCleaner.checkStuckSpotifyImports();

            expect(recovered).toBe(1);
            expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: next.id } })).status).toBe("failed");
            expect(logged).toHaveBeenCalledWith(expect.stringContaining(broken.id), expect.anything());
        } finally {
            spy.mockRestore();
            logged.mockRestore();
            await prisma.spotifyImportJob.deleteMany({ where: { id: { in: [broken.id, next.id] } } });
        }
    });

    it("is left alone while it is still young", async () => {
        const job = await pendingImport(5);

        const recovered = await queueCleaner.checkStuckSpotifyImports();

        expect(recovered).toBe(0);
        expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("pending");
        await prisma.spotifyImportJob.deleteMany({ where: { id: job.id } });
    });
});

describe("a scanning import asked to scan again", () => {
    const scanningImport = async () => {
        const job = await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status: "scanning", progress: 75, albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
        await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '15 minutes' WHERE id = ${job.id}`;
        return job;
    };

    it("counts as recovered only when a scan was queued", async () => {
        const job = await scanningImport();
        const ask = jest.spyOn(scanRequest, "requestScan")
            .mockResolvedValueOnce({ queued: false, reason: "already running" } as never)
            .mockResolvedValueOnce({ queued: true, jobId: "stub" } as never);

        const skipped = await queueCleaner.checkStuckSpotifyImports();
        await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '15 minutes' WHERE id = ${job.id}`;
        const queued = await queueCleaner.checkStuckSpotifyImports();
        ask.mockRestore();

        expect([skipped, queued]).toEqual([0, 1]);
        await prisma.spotifyImportJob.deleteMany({ where: { id: job.id } });
    });

    it("does not keep a stuck download back when its scan request throws", async () => {
        const scanning = await scanningImport();
        const downloading = await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status: "downloading", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
        await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '45 minutes' WHERE id = ${downloading.id}`;
        const ask = jest.spyOn(scanRequest, "requestScan").mockRejectedValue(new Error("connection lost"));
        const tell = jest.spyOn(downloadJobs, "tellOwner").mockResolvedValue();
        const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
        try {
            const recovered = await queueCleaner.checkStuckSpotifyImports();

            expect(tell).toHaveBeenCalledWith("import", downloading.id);
            expect(recovered).toBe(1);
            expect(logged).toHaveBeenCalledWith(expect.stringContaining(scanning.id), expect.anything());
        } finally {
            ask.mockRestore();
            tell.mockRestore();
            logged.mockRestore();
            await prisma.spotifyImportJob.deleteMany({ where: { id: { in: [scanning.id, downloading.id] } } });
        }
    });
});

it("closes a Discover batch left downloading past its two-hour limit, with no Lidarr set up", async () => {
    const batch = await prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date("2026-10-05T00:00:00.000Z"), targetSongCount: 1, totalAlbums: 1,
            status: "downloading", createdAt: new Date(Date.now() - 3 * HOURS),
        },
    });

    await queueCleaner.recoverStuckWork();

    expect(await prisma.discoveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
        status: "failed",
        errorMessage: "Batch timed out after 2 hours",
    });
});

it("still checks the imports when the Discover batch check throws", async () => {
    const batch = await prisma.discoveryBatch.create({
        data: {
            userId: USER, weekStart: new Date("2026-10-12T00:00:00.000Z"), targetSongCount: 1, totalAlbums: 1,
            status: "downloading",
        },
    });
    const job = await prisma.spotifyImportJob.create({
        data: {
            userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
            status: "scanning", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
        },
    });
    await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - interval '45 minutes' WHERE id = ${job.id}`;
    const spy = jest.spyOn(discoverWeeklyService, "checkStuckBatches").mockRejectedValue(new Error("connection lost"));
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    try {
        await expect(queueCleaner.recoverStuckWork()).resolves.toBeUndefined();

        expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("failed");
        expect(logged).toHaveBeenCalled();
    } finally {
        spy.mockRestore();
        logged.mockRestore();
        await prisma.spotifyImportJob.deleteMany({ where: { id: job.id } });
        await prisma.discoveryBatch.deleteMany({ where: { id: batch.id } });
    }
});

describe("a cancelled import whose clean-up stopped part-way", () => {
    const cancelledImport = async (minutesAgo: number) => {
        const job = await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status: "cancelled", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
        await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - make_interval(mins => ${minutesAgo}::int) WHERE id = ${job.id}`;
        await prisma.downloadJob.create({
            data: {
                id: `${job.id}-dl`, userId: USER, subject: "Album", type: "album", status: "failed",
                metadata: { downloadType: "spotify_import", spotifyImportJobId: job.id },
            },
        });
        return job;
    };

    afterEach(async () => {
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    });

    it("finishes the clean-up once it has sat for a while", async () => {
        const job = await cancelledImport(30);

        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(await prisma.spotifyImportJob.findUnique({ where: { id: job.id } })).toBeNull();
        expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(0);
    });

    it("leaves a cancel that is still being carried out", async () => {
        const job = await cancelledImport(0);

        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(await prisma.spotifyImportJob.findUnique({ where: { id: job.id } })).not.toBeNull();
    });
});

describe("a failed import whose failure notice was lost", () => {
    const failedImport = async (minutesAgo: number) => {
        const job = await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status: "failed", error: "Scan timed out after 30 minutes", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
        await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - make_interval(mins => ${minutesAgo}::int) WHERE id = ${job.id}`;
        return job;
    };
    const notices = () => prisma.notification.findMany({ where: { userId: USER } });

    beforeEach(async () => {
        await prisma.notification.deleteMany({ where: { userId: USER } });
        await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    });

    afterEach(async () => {
        await prisma.notification.deleteMany({ where: { userId: USER } });
        await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    });

    it("tells the person once it has sat a while, and leaves the import as it is", async () => {
        const job = await failedImport(10);

        await queueCleaner.recoverStuckWork();

        expect(await notices()).toEqual([expect.objectContaining({
            type: "error", title: "Import failed", message: `"Today's Top Hits": Scan timed out after 30 minutes`,
            groupKey: `import-failed:${job.id}`, read: false, cleared: false,
        })]);
        expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
            status: "failed", error: "Scan timed out after 30 minutes",
        });

        await queueCleaner.recoverStuckWork();
        expect(await notices()).toHaveLength(1);
    });

    it("tells the rest when one notice cannot be sent", async () => {
        // Oldest first, so the refused notice comes before the one that is sent.
        const refused = await failedImport(11);
        const told = await failedImport(10);
        const send = notificationService.notifyImportFailed.bind(notificationService);
        const spy = jest.spyOn(notificationService, "notifyImportFailed").mockImplementation((userId, importJobId, ...rest) =>
            importJobId === refused.id ? Promise.reject(new Error("connection lost")) : send(userId, importJobId, ...rest));
        try {
            await queueCleaner.recoverStuckWork();
        } finally {
            spy.mockRestore();
        }

        expect((await notices()).map((n) => n.groupKey)).toEqual([`import-failed:${told.id}`]);
    });

    it("is told although the stuck-import check throws", async () => {
        const job = await failedImport(10);
        const spy = jest.spyOn(queueCleaner, "checkStuckSpotifyImports").mockRejectedValue(new Error("connection lost"));
        await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status: "scanning", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
        try {
            await expect(queueCleaner.recoverStuckWork()).resolves.toBeUndefined();
        } finally {
            spy.mockRestore();
        }

        expect((await notices()).map((n) => n.groupKey)).toEqual([`import-failed:${job.id}`]);
    });

    it("tells the person when only someone else holds a notice under that key", async () => {
        const job = await failedImport(10);
        await prisma.user.upsert({
            where: { id: OTHER_USER }, update: {},
            create: { id: OTHER_USER, username: OTHER_USER, passwordHash: "x", role: "user", tokenVersion: 0 },
        });
        try {
            await prisma.notification.create({
                data: { userId: OTHER_USER, type: "error", title: "Import failed", groupKey: `import-failed:${job.id}` },
            });

            await queueCleaner.recoverStuckWork();

            expect((await notices()).map((n) => n.groupKey)).toEqual([`import-failed:${job.id}`]);
        } finally {
            await prisma.user.deleteMany({ where: { id: OTHER_USER } });
        }
    });

    it("does not bring back a notice the person already cleared", async () => {
        const job = await failedImport(10);
        await prisma.notification.create({
            data: {
                userId: USER, type: "error", title: "Import failed", groupKey: `import-failed:${job.id}`,
                message: `"Today's Top Hits": Scan timed out after 30 minutes`, read: true, cleared: true,
            },
        });

        await queueCleaner.recoverStuckWork();

        expect(await notices()).toEqual([expect.objectContaining({ read: true, cleared: true })]);
    });

    it("leaves a failure that was just written, whose notice may still be on its way", async () => {
        await failedImport(1);

        await queueCleaner.recoverStuckWork();

        expect(await notices()).toEqual([]);
    });

    it("leaves a failure from over a day ago, whose notice may have been cleared away with age", async () => {
        await failedImport(25 * 60);

        await queueCleaner.recoverStuckWork();

        expect(await notices()).toEqual([]);
    });
});

describe("a failed import that still has downloads open", () => {
    const failedImport = async (minutesAgo: number, downloads: string[]) => {
        const job = await prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status: "failed", error: "Worker crashed", albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
        await prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - make_interval(mins => ${minutesAgo}::int) WHERE id = ${job.id}`;
        for (const [i, status] of downloads.entries()) {
            await prisma.downloadJob.create({
                data: {
                    id: `${job.id}-dl-${i}`, userId: USER, subject: `Album ${i}`, type: "album", status, lidarrAlbumId: 300 + i,
                    metadata: { downloadType: "spotify_import", spotifyImportJobId: job.id },
                },
            });
        }
        return job;
    };
    const downloadsOf = (importJobId: string) =>
        prisma.downloadJob.findMany({ where: { metadata: { path: ["spotifyImportJobId"], equals: importJobId } }, orderBy: { id: "asc" } });
    let stop: jest.SpyInstance;

    beforeEach(async () => {
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        await prisma.notification.deleteMany({ where: { userId: USER } });
        await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
        stop = jest.spyOn(simpleDownloadManager, "cancelJobs").mockResolvedValue([]);
    });

    afterEach(async () => {
        await downloadJobs.whenIdle();
        stop.mockRestore();
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        await prisma.notification.deleteMany({ where: { userId: USER } });
        await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    });

    it("cancels them once the failure has sat past the grace, and leaves the import as it is", async () => {
        const job = await failedImport(11, ["pending", "processing"]);

        const recovered = await queueCleaner.checkStuckSpotifyImports();
        await downloadJobs.whenIdle();

        expect(recovered).toBe(1);
        expect(stop).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({ id: `${job.id}-dl-0` }), expect.objectContaining({ id: `${job.id}-dl-1` }),
        ]));
        expect((await downloadsOf(job.id)).map((d) => d.status)).toEqual(["failed", "failed"]);
        expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
            status: "failed", error: "Worker crashed",
        });
        expect(await prisma.notification.findMany({ where: { userId: USER } })).toEqual([]);
    });

    it("leaves a failure that was just written, and one whose downloads are all settled", async () => {
        const young = await failedImport(5, ["processing"]);
        await failedImport(3 * 60, ["completed", "failed"]);

        const recovered = await queueCleaner.checkStuckSpotifyImports();
        await downloadJobs.whenIdle();

        expect(recovered).toBe(0);
        expect(stop).not.toHaveBeenCalled();
        expect((await downloadsOf(young.id)).map((d) => d.status)).toEqual(["processing"]);
    });

    it("is checked although no other import is watched", async () => {
        await failedImport(11, ["processing"]);
        const check = jest.spyOn(queueCleaner, "checkStuckSpotifyImports").mockResolvedValue(0);
        try {
            await queueCleaner.recoverStuckWork();

            expect(check).toHaveBeenCalledTimes(1);
        } finally {
            check.mockRestore();
        }
    });
});

describe("an import's download that Lidarr could not let go of", () => {
    const { replay } = useLidarrCancelScenario();
    // The download and album the recorded Lidarr run queued.
    const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
    const LIDARR_ALBUM = 308;
    let quiet: jest.SpyInstance[];

    const importRow = (status: string, error: string | null = null) =>
        prisma.spotifyImportJob.create({
            data: {
                userId: USER, spotifyPlaylistId: "37i9dQZF1DXcBWIGoYBM5M", playlistName: "Today's Top Hits",
                status, error, albumsTotal: 1, tracksTotal: 1, pendingTracks: [],
            },
        });
    const downloadOf = (importJobId: string) =>
        prisma.downloadJob.create({
            data: {
                userId: USER, subject: "Album", type: "album", status: "processing", lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM,
                metadata: { downloadType: "spotify_import", spotifyImportJobId: importJobId },
            },
        });
    const age = (importJobId: string, minutes: number) =>
        prisma.$executeRaw`UPDATE "SpotifyImportJob" SET "updatedAt" = now() - make_interval(mins => ${minutes}::int) WHERE id = ${importJobId}`;

    beforeEach(() => {
        quiet = [jest.spyOn(logger, "warn").mockImplementation(() => undefined), jest.spyOn(logger, "error").mockImplementation(() => undefined)];
    });

    afterEach(async () => {
        await downloadJobs.whenIdle();
        quiet.forEach((spy) => spy.mockRestore());
        await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        await prisma.notification.deleteMany({ where: { userId: USER } });
        await prisma.spotifyImportJob.deleteMany({ where: { userId: USER } });
    });

    it("of a failed import stays open while Lidarr is down, and is cancelled once Lidarr is back", async () => {
        const job = await importRow("failed", "Worker crashed");
        const download = await downloadOf(job.id);
        await age(job.id, 11);
        replay().refuse("DELETE", "/api/v1/queue/");

        expect(await queueCleaner.checkStuckSpotifyImports()).toBe(0);
        await downloadJobs.whenIdle();
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: download.id } })).status).toBe("processing");

        replay().allow();
        expect(await queueCleaner.checkStuckSpotifyImports()).toBe(1);
        await downloadJobs.whenIdle();
        expect((await prisma.downloadJob.findUniqueOrThrow({ where: { id: download.id } })).status).toBe("failed");
        expect(await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "failed", error: "Worker crashed" });
        expect(await prisma.notification.findMany({ where: { userId: USER } })).toEqual([]);
    });

    it("of a cancelled import keeps the import, and the next check with Lidarr back finishes the clean-up", async () => {
        const { playlistImportService } = await import("../../services/playlistImport");
        const job = await importRow("downloading");
        await downloadOf(job.id);
        replay().refuse("DELETE", "/api/v1/queue/");

        await playlistImportService.cancelJob(job.id);
        await downloadJobs.whenIdle();
        expect((await prisma.spotifyImportJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("cancelled");
        expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(1);

        replay().allow();
        await age(job.id, 30);
        await queueCleaner.checkStuckSpotifyImports();
        await downloadJobs.whenIdle();
        expect(await prisma.spotifyImportJob.findUnique({ where: { id: job.id } })).toBeNull();
        expect(await prisma.downloadJob.count({ where: { userId: USER } })).toBe(0);
        expect(await prisma.notification.findMany({ where: { userId: USER } })).toEqual([]);
    });
});

describe("a download removed while Lidarr could not let go", () => {
    const { replay, unmonitored, removedFromQueue } = useLidarrCancelScenario();
    // The download and album the recorded Lidarr run queued.
    const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
    const LIDARR_ALBUM = 308;
    let quiet: jest.SpyInstance[];

    const heldDownload = (metadata: Record<string, any>, lidarrAlbumId = LIDARR_ALBUM) =>
        prisma.downloadJob.create({
            data: {
                userId: USER, subject: "Album", type: "album", status: "processing",
                lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId, metadata,
            },
        });

    beforeEach(async () => {
        quiet = [jest.spyOn(logger, "warn").mockImplementation(() => undefined), jest.spyOn(logger, "error").mockImplementation(() => undefined)];
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    });

    afterEach(async () => {
        await downloadJobs.whenIdle();
        quiet.forEach((spy) => spy.mockRestore());
        await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        await prisma.notification.deleteMany({ where: { userId: USER } });
    });

    it("stays on the list, still owing the stop, while Lidarr is still down", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Removed", remove: true } });
        replay().refuse("DELETE", "/api/v1/queue/");

        await queueCleaner.recoverStuckWork();

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row.status).toBe("processing");
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
    });

    it("comes off the list on a later check once Lidarr lets go", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Removed", remove: true } });
        replay().refuse("DELETE", "/api/v1/queue/");
        await queueCleaner.recoverStuckWork();

        replay().allow();
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(await prisma.downloadJob.count({ where: { id: job.id } })).toBe(0);
        expect(await prisma.notification.findMany({ where: { userId: USER } })).toEqual([]);
    });

    it("cancels a stop that owed a cancel, with the reason it owed, and forgets the stop", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Cleaned up as stale by user request", remove: false } });

        await queueCleaner.recoverStuckWork();

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cleaned up as stale by user request" });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("comes off the list when Lidarr has deleted the album it owed the remove of", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Removed", remove: true } }, DELETED_ALBUM);
        replay().answerFrom(deletedAlbumReplies());

        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(unmonitored()).toEqual([[DELETED_ALBUM]]);
        expect(await prisma.downloadJob.count({ where: { id: job.id } })).toBe(0);
    });

    it("cancels a stop owing a cancel on an album Lidarr has deleted, and forgets the stop", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Cleaned up as stale by user request", remove: false } }, DELETED_ALBUM);
        replay().answerFrom(deletedAlbumReplies());

        await queueCleaner.recoverStuckWork();

        expect(unmonitored()).toEqual([[DELETED_ALBUM]]);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cleaned up as stale by user request" });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("ignores a stopOwed that is not a marked stop, asking Lidarr nothing", async () => {
        const job = await heldDownload({ stopOwed: "Removed" });

        await queueCleaner.recoverStuckWork();

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row.status).toBe("processing");
        expect(removedFromQueue().length).toBe(0);
    });

    it("asks Lidarr once per check when it gives no answer, whatever stops its jobs owe", async () => {
        const noAnswer = Object.assign(new Error("connect ECONNREFUSED"), { isAxiosError: true });
        const queue = jest.spyOn(lidarrService, "getQueueItems").mockRejectedValue(noAnswer);
        const removing = await heldDownload({ stopOwed: { reason: "Removed", remove: true } });
        const cancelling = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: "Album", type: "album", status: "processing", lidarrRef: "OTHERDOWNLOAD",
                metadata: { stopOwed: { reason: "Cleaned up as stale by user request", remove: false } },
            },
        });

        await queueCleaner.recoverStuckWork();

        const asked = queue.mock.calls.length;
        queue.mockRestore();
        expect(asked).toBe(1);
        for (const job of [removing, cancelling]) {
            const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
            expect(row.status).toBe("processing");
            expect(row.metadata).toHaveProperty("stopOwed");
        }
        await prisma.handledDownload.deleteMany({ where: { downloadId: "OTHERDOWNLOAD" } });
    });

    it("still asks Lidarr when the job settled while Lidarr was down, and removes it once let go", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Removed", remove: true } });
        // The outage outlasted the download: the stall check failed it with its own answer while Lidarr was down.
        await downloadJobs.fail([{ id: job.id }], "Download took over 2 hours");
        replay().refuse("DELETE", "/api/v1/queue/");

        await queueCleaner.recoverStuckWork();

        expect(removedFromQueue().length).toBeGreaterThan(0);
        const held = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(held).toMatchObject({ status: "failed", error: "Download took over 2 hours" });
        expect(held.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });

        replay().allow();
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(await prisma.downloadJob.count({ where: { id: job.id } })).toBe(0);
    });

    it("starts a retried download clean: it does not inherit the failed row's owed stop", async () => {
        // The outage outlasted the download, it failed on the stall clock, and the person asked for the album again.
        const original = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: "Kima Artist - Kima Album", type: "album", status: "processing",
                lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM,
                targetMbid: "11111111-1111-1111-1111-111111111111",
                metadata: { stopOwed: { reason: "Removed", remove: true }, artistName: "Kima Artist", albumTitle: "Kima Album" },
            },
        });
        await downloadJobs.fail([{ id: original.id }], "Download took over 2 hours");
        const failed = await prisma.downloadJob.findUniqueOrThrow({ where: { id: original.id } });
        const outcome = await downloadJobs.retryAlbum(failed, {
            kind: "album", targetMbid: failed.targetMbid!, artistName: "Kima Artist", albumTitle: "Kima Album",
        });
        if (!("replacement" in outcome)) throw new Error("retry made no replacement");
        const retried = outcome.replacement;

        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(await prisma.downloadJob.count({ where: { id: original.id } })).toBe(0);
        const fresh = await prisma.downloadJob.findUniqueOrThrow({ where: { id: retried.id } });
        expect(fresh).toMatchObject({ status: "pending" });
        expect(fresh.metadata).not.toHaveProperty("stopOwed");
        // The retry holds the album: the old row's stop lands without unwatching what the person just asked for.
        expect(unmonitored().flat()).not.toContain(LIDARR_ALBUM);
    });

    it("marks the stop owed on a job that completed while Lidarr refused it, and removes it once Lidarr lets go", async () => {
        const job = await heldDownload({});
        // The album turned up in the library by another route while the remove waited on Lidarr.
        replay().whileAsked("DELETE", "/api/v1/queue/", () => downloadJobs.complete([{ id: job.id }]));
        replay().refuse("DELETE", "/api/v1/queue/");

        expect(await simpleDownloadManager.removeJobs([job])).toBe(0);

        const held = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(held.status).toBe("completed");
        expect(held.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });

        replay().allow();
        const askedBefore = removedFromQueue().length;
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(removedFromQueue().length).toBeGreaterThan(askedBefore);
        expect(await prisma.downloadJob.count({ where: { id: job.id } })).toBe(0);
    });

    it("marks the stop owed on a job the stall clock failed while Lidarr refused it, and keeps its answer when let go", async () => {
        const job = await heldDownload({});
        replay().whileAsked("DELETE", "/api/v1/queue/", () => downloadJobs.fail([{ id: job.id }], "Download took over 2 hours"));
        replay().refuse("DELETE", "/api/v1/queue/");

        const { letGo } = await simpleDownloadManager.stopAtLidarr([job], { reason: "Cancelled by user", remove: false });

        expect(letGo).toEqual([]);
        const held = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(held).toMatchObject({ status: "failed", error: "Download took over 2 hours" });
        expect(held.metadata).toMatchObject({ stopOwed: { reason: "Cancelled by user", remove: false } });

        replay().allow();
        const askedBefore = removedFromQueue().length;
        await queueCleaner.recoverStuckWork();

        expect(removedFromQueue().length).toBeGreaterThan(askedBefore);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Download took over 2 hours" });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("owes the person's remove once they remove a settled job still owing a cancel that Lidarr refuses again", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Cancelled by user", remove: false } });
        await downloadJobs.fail([{ id: job.id }], "Download took over 2 hours");
        replay().refuse("DELETE", "/api/v1/queue/");
        const failed = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });

        expect(await simpleDownloadManager.removeJobs([failed])).toBe(0);

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Download took over 2 hours" });
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
    });

    it("keeps a remove the person made while a cancel waited on Lidarr, when Lidarr refuses both", async () => {
        const job = await heldDownload({});
        replay().whileAsked("DELETE", "/api/v1/queue/", () =>
            downloadJobs.markStopOwed([job.id], { reason: "Removed", remove: true })
        );
        replay().refuse("DELETE", "/api/v1/queue/");

        await simpleDownloadManager.stopAtLidarr([job], { reason: "Cancelled by user", remove: false });

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
    });

    // The person's remove, which Lidarr refused, marked once while the cancel's own ask is in the air.
    const removeDuringTheAsk = (id: string) => {
        let marked = false;
        replay().whileAsked("DELETE", "/api/v1/queue/", async () => {
            if (marked) return;
            marked = true;
            await downloadJobs.markStopOwed([id], { reason: "Removed", remove: true });
        });
    };

    it("removes a running job whose remove was marked while a cancel waited, once Lidarr lets the cancel go", async () => {
        const job = await heldDownload({});
        removeDuringTheAsk(job.id);

        const { letGo } = await simpleDownloadManager.stopAtLidarr([job], { reason: "Cancelled by user", remove: false });
        await downloadJobs.whenIdle();

        expect(letGo.map((j) => j.id)).toEqual([job.id]);
        expect(await prisma.downloadJob.count({ where: { id: job.id } })).toBe(0);
    });

    it("removes a settled job owing a cancel whose remove was marked while the cancel waited, once Lidarr lets go", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Cancelled by user", remove: false } });
        await downloadJobs.fail([{ id: job.id }], "Download took over 2 hours");
        const failed = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        removeDuringTheAsk(job.id);

        await simpleDownloadManager.stopAtLidarr([failed], { reason: "Cancelled by user", remove: false });
        await downloadJobs.whenIdle();

        expect(await prisma.downloadJob.count({ where: { id: job.id } })).toBe(0);
    });

    // The person asks for the album again just after `step` runs once: the re-ask forgets the stop as it read it.
    const reaskAfter = (step: "cancelUnlessRemoveOwed" | "findOwingRemove", id: string) => {
        const original = downloadJobs[step] as (...args: any[]) => Promise<any>;
        return jest.spyOn(downloadJobs, step).mockImplementationOnce((async (...args: any[]) => {
            const answer = await original(...args);
            await downloadJobs.revokeStopOwed(await prisma.downloadJob.findUniqueOrThrow({ where: { id } }));
            return answer;
        }) as never);
    };

    it("cancels a running job whose remove a re-ask took back after the cancel skipped it", async () => {
        const job = await heldDownload({});
        removeDuringTheAsk(job.id);
        const skip = reaskAfter("cancelUnlessRemoveOwed", job.id);

        try {
            await simpleDownloadManager.stopAtLidarr([job], { reason: "Cancelled by user", remove: false });
            await downloadJobs.whenIdle();
            expect(skip.mock.calls[0]).toEqual([[expect.objectContaining({ id: job.id })], "Cancelled by user"]);
        } finally {
            skip.mockRestore();
        }

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect(row.metadata).toMatchObject({ cancelled: true });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("keeps, cancelled, a running job whose remove a re-ask took back after the cancel read it owed", async () => {
        const job = await heldDownload({});
        removeDuringTheAsk(job.id);
        const read = reaskAfter("findOwingRemove", job.id);

        try {
            await simpleDownloadManager.stopAtLidarr([job], { reason: "Cleaned up as stale by user request", remove: false });
            await downloadJobs.whenIdle();
            expect(read.mock.calls[0]).toEqual([[job.id]]);
            expect(await read.mock.results[0].value).toEqual([job.id]);
        } finally {
            read.mockRestore();
        }

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cleaned up as stale by user request", cleared: false });
        expect(row.metadata).toMatchObject({ cancelled: true });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("keeps, cancelled, a job owing a remove that a re-ask took back while its rerun waited on Lidarr", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Removed", remove: true } });
        let reasked = false;
        replay().whileAsked("DELETE", "/api/v1/queue/", async () => {
            if (reasked) return;
            reasked = true;
            await downloadJobs.revokeStopOwed(job);
        });

        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(reasked).toBe(true);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", cleared: false });
        expect(row.metadata).toMatchObject({ cancelled: true });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("removes a job a person removes again even when a re-ask takes back the remove it already owed", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Removed", remove: true } });
        let reasked = false;
        replay().whileAsked("DELETE", "/api/v1/queue/", async () => {
            if (reasked) return;
            reasked = true;
            await downloadJobs.revokeStopOwed(job);
        });

        expect(await simpleDownloadManager.removeJobs([job])).toBe(1);
        await downloadJobs.whenIdle();

        expect(reasked).toBe(true);
        expect(await prisma.downloadJob.count({ where: { id: job.id } })).toBe(0);
    });

    it("cancels a running job no remove reached, forgetting its stop, when Lidarr lets the cancel go", async () => {
        const job = await heldDownload({});

        await simpleDownloadManager.stopAtLidarr([job], { reason: "Cancelled by user", remove: false });

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect(row.metadata).toMatchObject({ cancelled: true });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("keeps the stop Lidarr refused although cancelling the jobs it let go of then fails", async () => {
        const job = await heldDownload({});
        const soulseek = await prisma.downloadJob.create({
            data: { userId: USER, subject: "Other", type: "album", status: "processing" },
        });
        replay().refuse("DELETE", "/api/v1/queue/");
        const cancel = jest.spyOn(downloadJobs, "cancelUnlessRemoveOwed").mockRejectedValueOnce(new Error("db down"));

        try {
            await expect(
                simpleDownloadManager.stopAtLidarr([job, soulseek], { reason: "Cancelled by user", remove: false })
            ).rejects.toThrow("db down");
            // The fault hit the settle of the job Lidarr let go of.
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(cancel).toHaveBeenCalledWith([expect.objectContaining({ id: soulseek.id })], "Cancelled by user");
        } finally {
            cancel.mockRestore();
        }

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row.status).toBe("processing");
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Cancelled by user", remove: false } });
    });

    it("leaves no owed stop on a job Lidarr let go of, though it completed during the call", async () => {
        const job = await heldDownload({});
        replay().whileAsked("DELETE", "/api/v1/queue/", () => downloadJobs.complete([{ id: job.id }]));

        const { letGo } = await simpleDownloadManager.stopAtLidarr([job], { reason: "Cancelled by user", remove: false });

        expect(letGo.map((j) => j.id)).toEqual([job.id]);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row.status).toBe("completed");
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("keeps a settled job's own answer when its owed stop lands, and forgets the stop", async () => {
        const job = await heldDownload({ stopOwed: { reason: "Cleaned up as stale by user request", remove: false } });
        await downloadJobs.fail([{ id: job.id }], "Download took over 2 hours");

        await queueCleaner.recoverStuckWork();

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row).toMatchObject({ status: "failed", error: "Download took over 2 hours" });
        expect(row.metadata).not.toHaveProperty("stopOwed");
        expect(removedFromQueue().length).toBeGreaterThan(0);
        expect(unmonitored().flat()).toContain(LIDARR_ALBUM);
    });
});

describe("a download that starts on a Lidarr album while a stop waits on Lidarr", () => {
    const { replay, unmonitored } = useLidarrCancelScenario();
    // The download the recorded Lidarr run queued, and an album the starting job takes in Lidarr meanwhile.
    const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
    const LIDARR_ALBUM = 308;
    const STARTED_ALBUM = 504;
    let quiet: jest.SpyInstance[];

    const pendingJob = () =>
        prisma.downloadJob.create({
            data: { userId: USER, subject: "Pending album", type: "album", status: "pending", targetMbid: "mbid-starting", metadata: {} },
        });
    // A running download on Lidarr's queue, with no album of its own: the stop's first Lidarr call.
    const queuedDownload = () =>
        prisma.downloadJob.create({
            data: { userId: USER, subject: "Queued album", type: "album", status: "processing", lidarrRef: LIDARR_DOWNLOAD, metadata: {} },
        });
    // The acquisition reaches `start` once Lidarr has added and monitored the album, while the stop asks Lidarr.
    const startDuringTheStop = (jobId: string) => {
        let started = false;
        replay().whileAsked("DELETE", "/api/v1/queue/", async () => {
            if (started) return;
            started = true;
            expect(await downloadJobs.start(jobId, { correlationId: "ticket-92", lidarrAlbumId: STARTED_ALBUM })).toBe(true);
        });
    };

    beforeEach(async () => {
        quiet = [jest.spyOn(logger, "warn").mockImplementation(() => undefined), jest.spyOn(logger, "error").mockImplementation(() => undefined)];
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    });

    afterEach(async () => {
        await downloadJobs.whenIdle();
        quiet.forEach((spy) => spy.mockRestore());
        await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
        await prisma.notification.deleteMany({ where: { userId: USER } });
    });

    it("ends the job cancelled with the album it took unmonitored", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);

        const { letGo } = await simpleDownloadManager.stopAtLidarr([pending, queued], { reason: "Cancelled by user", remove: false });

        expect(letGo.map((j) => j.id).sort()).toEqual([pending.id, queued.id].sort());
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cancelled by user", lidarrAlbumId: STARTED_ALBUM });
        expect(row.metadata).not.toHaveProperty("stopOwed");
        expect(unmonitored().flat()).toContain(STARTED_ALBUM);
    });

    it("owes the stop when Lidarr refuses the album it took, and the next stuck-work run lets it go", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);
        replay().refuse("PUT", "/api/v1/album/monitor");
        replay().refuse("GET", `/api/v1/album/${STARTED_ALBUM}`); // nor says whether it still has the album

        const { letGo, held } = await simpleDownloadManager.stopAtLidarr([pending, queued], { reason: "Cancelled by user", remove: false });

        expect(letGo.map((j) => j.id)).toEqual([queued.id]);
        expect(held.map((j) => j.id)).toEqual([pending.id]);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } });
        expect(row).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Cancelled by user", remove: false } });

        replay().allow();
        const askedBefore = unmonitored().length;
        await queueCleaner.recoverStuckWork();

        expect(unmonitored().slice(askedBefore).flat()).toContain(STARTED_ALBUM);
        const after = await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } });
        expect(after).toMatchObject({ status: "failed", error: "Cancelled by user" });
        expect(after.metadata).not.toHaveProperty("stopOwed");
    });

    it("owes the stop on the album a job took before Lidarr is asked to let it go", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);
        let whileAsked: unknown;
        replay().whileAsked("PUT", "/api/v1/album/monitor", async () => {
            whileAsked = (await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } })).metadata;
        });

        await simpleDownloadManager.stopAtLidarr([pending, queued], { reason: "Cancelled by user", remove: false });

        expect(whileAsked).toMatchObject({ stopOwed: { reason: "Cancelled by user", remove: false } });
    });

    it("removes the job and unmonitors the album it took when the person removed it", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);

        expect(await simpleDownloadManager.removeJobs([pending, queued])).toBe(2);

        await downloadJobs.whenIdle();
        expect(await prisma.downloadJob.count({ where: { id: { in: [pending.id, queued.id] } } })).toBe(0);
        expect(unmonitored().flat()).toContain(STARTED_ALBUM);
    });

    it("keeps a removed job owing the remove when Lidarr refuses the album it took, until Lidarr lets go", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);
        replay().refuse("PUT", "/api/v1/album/monitor");
        replay().refuse("GET", `/api/v1/album/${STARTED_ALBUM}`); // nor says whether it still has the album

        expect(await simpleDownloadManager.removeJobs([pending, queued])).toBe(1);

        await downloadJobs.whenIdle();
        expect(await prisma.downloadJob.count({ where: { id: queued.id } })).toBe(0);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } });
        expect(row.status).toBe("failed");
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });

        replay().allow();
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();

        expect(await prisma.downloadJob.count({ where: { id: pending.id } })).toBe(0);
        expect(unmonitored().flat()).toContain(STARTED_ALBUM);
    });

    // The delete of the taken row fails once; the rest of the stop runs as it would.
    const failTheTakenRemove = (id: string) => {
        const real = downloadJobs.remove;
        return jest.spyOn(downloadJobs, "remove").mockImplementation((jobs, opts) =>
            jobs.some((j) => j.id === id) ? Promise.reject(new Error("db down")) : real(jobs, opts)
        );
    };

    it("keeps a removed job owing the remove when its delete fails after Lidarr let go of what it took", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);
        const remove = failTheTakenRemove(pending.id);

        try {
            await expect(simpleDownloadManager.removeJobs([pending, queued])).rejects.toThrow("db down");
            expect(remove).toHaveBeenCalledWith([{ id: pending.id }]);
            await downloadJobs.whenIdle();
        } finally {
            remove.mockRestore();
        }

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } });
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();
        expect(await prisma.downloadJob.count({ where: { id: pending.id } })).toBe(0);
    });

    it("keeps a job owing the remove marked while a cancel waited when its delete fails after Lidarr let go", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);
        replay().whileAsked("DELETE", "/api/v1/queue/", () =>
            downloadJobs.markStopOwed([pending.id], { reason: "Removed", remove: true })
        );
        const remove = failTheTakenRemove(pending.id);

        try {
            await expect(
                simpleDownloadManager.stopAtLidarr([pending, queued], { reason: "Cancelled by user", remove: false })
            ).rejects.toThrow("db down");
            expect(remove).toHaveBeenCalledWith([{ id: pending.id }], { whileRemoveOwed: true });
            await downloadJobs.whenIdle();
        } finally {
            remove.mockRestore();
        }

        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } });
        expect(row.metadata).toMatchObject({ stopOwed: { reason: "Removed", remove: true } });
        await queueCleaner.recoverStuckWork();
        await downloadJobs.whenIdle();
        expect(await prisma.downloadJob.count({ where: { id: pending.id } })).toBe(0);
    });

    it("removes a job that took an album and was removed while a cancel waited, once Lidarr lets that album go", async () => {
        const pending = await pendingJob();
        const queued = await queuedDownload();
        startDuringTheStop(pending.id);
        replay().whileAsked("DELETE", "/api/v1/queue/", () =>
            downloadJobs.markStopOwed([pending.id], { reason: "Removed", remove: true })
        );

        await simpleDownloadManager.stopAtLidarr([pending, queued], { reason: "Cancelled by user", remove: false });
        await downloadJobs.whenIdle();

        expect(unmonitored().flat()).toContain(STARTED_ALBUM);
        expect(await prisma.downloadJob.count({ where: { id: pending.id } })).toBe(0);
        expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
            status: "failed", error: "Cancelled by user",
        });
    });

    it("lets go of an album a job took before a timeout failed it, though the stop read it without one", async () => {
        // `failBatchDownloads`' order: the week's jobs are read, a start lands, the fail settles them owing the stop.
        const pending = await pendingJob();
        const owed = { reason: "Discovery batch timed out", remove: false };
        expect(await downloadJobs.start(pending.id, { correlationId: "ticket-92", lidarrAlbumId: STARTED_ALBUM })).toBe(true);
        const [failed] = await downloadJobs.failAndStop([pending], owed.reason, owed);

        await simpleDownloadManager.stopAtLidarr([{ ...pending, status: failed.status, metadata: failed.metadata }], owed);

        expect(unmonitored().flat()).toContain(STARTED_ALBUM);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: pending.id } });
        expect(row.metadata).not.toHaveProperty("stopOwed");
    });

    it("asks Lidarr nothing more for a stop whose jobs took on nothing during it", async () => {
        const running = await prisma.downloadJob.create({
            data: {
                userId: USER, subject: "Running album", type: "album", status: "processing",
                lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM, metadata: {},
            },
        });

        await simpleDownloadManager.stopAtLidarr([running], { reason: "Cancelled by user", remove: false });

        expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
        expect(replay().asked.filter((a) => a.method === "DELETE")).toHaveLength(1);
    });
});

describe("a Lidarr release owed with no job left to owe it", () => {
    const { replay, unmonitored, removedFromQueue } = useLidarrCancelScenario();
    // The download and album the recorded Lidarr run queued.
    const LIDARR_DOWNLOAD = "70C868D890F259E14337C4B7F37FA5E6A41B9C9F";
    const LIDARR_ALBUM = 308;
    const ALBUM_MBID = "mbid-owed-release";
    let quiet: jest.SpyInstance[];

    // Recorded two minutes ago, past the minute a record waits for Lidarr's queue to list a download it just grabbed.
    const owe = (
        data: Partial<{ lidarrRef: string; lidarrAlbumId: number; createdAt: Date }> = { lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM }
    ) =>
        prisma.lidarrReleaseOwed.create({
            data: { createdAt: new Date(Date.now() - 120_000), ...data, mbids: [ALBUM_MBID], reason: "Lidarr's search grabbed nothing" },
        });
    const owed = () => prisma.lidarrReleaseOwed.findMany({ where: { mbids: { has: ALBUM_MBID } } });

    beforeEach(async () => {
        quiet = [jest.spyOn(logger, "warn").mockImplementation(() => undefined), jest.spyOn(logger, "error").mockImplementation(() => undefined)];
        await prisma.lidarrReleaseOwed.deleteMany({ where: { mbids: { has: ALBUM_MBID } } });
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    });

    afterEach(async () => {
        await downloadJobs.whenIdle();
        jest.restoreAllMocks();
        quiet.forEach((spy) => spy.mockRestore());
        await prisma.lidarrReleaseOwed.deleteMany({ where: { mbids: { has: ALBUM_MBID } } });
        await prisma.handledDownload.deleteMany({ where: { downloadId: LIDARR_DOWNLOAD } });
        await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    });

    it("is kept while Lidarr refuses, and dropped once a later pass has Lidarr let go of the download and album", async () => {
        const debt = await owe();
        replay().refuse("PUT", "/api/v1/album/monitor");

        await queueCleaner.recoverStuckWork();

        expect(removedFromQueue()).toHaveLength(1);
        expect(await owed()).toEqual([expect.objectContaining({ id: debt.id, lidarrRef: null, lidarrAlbumId: LIDARR_ALBUM })]);

        replay().allow();
        await queueCleaner.recoverStuckWork();

        expect(unmonitored().at(-1)).toEqual([LIDARR_ALBUM]);
        expect(removedFromQueue()).toHaveLength(1);
        expect(await owed()).toEqual([]);
    });

    it("waits a pass when recorded under a minute ago, as Lidarr's queue may not list a download it just grabbed", async () => {
        await owe({ lidarrRef: LIDARR_DOWNLOAD, lidarrAlbumId: LIDARR_ALBUM, createdAt: new Date() });

        await queueCleaner.recoverStuckWork();

        expect(await owed()).toHaveLength(1);
        expect(removedFromQueue()).toEqual([]);
        expect(unmonitored()).toEqual([]);
    });

    it("is kept while another caller's claim on the download stands and Lidarr's queue still holds it", async () => {
        await prisma.handledDownload.create({ data: { downloadId: LIDARR_DOWNLOAD, reason: "Cancelled" } });
        await owe({ lidarrRef: LIDARR_DOWNLOAD });

        await queueCleaner.recoverStuckWork();

        expect(removedFromQueue()).toEqual([]);
        expect(await owed()).toHaveLength(1);

        // The claim outlives a removal that worked, so the download leaving the queue is what lets the record go.
        jest.spyOn(lidarrService, "getQueueItems").mockResolvedValue([]);
        await queueCleaner.recoverStuckWork();

        expect(await owed()).toEqual([]);
    });

    it("is dropped when Lidarr no longer has the album, whose unmonitor it answers 500", async () => {
        await owe({ lidarrAlbumId: DELETED_ALBUM });
        replay().answerFrom(deletedAlbumReplies());

        await queueCleaner.recoverStuckWork();

        expect(unmonitored()).toEqual([[DELETED_ALBUM]]);
        expect(await owed()).toEqual([]);
    });

    it("is kept while Lidarr's queue refuses the removal", async () => {
        await owe({ lidarrRef: LIDARR_DOWNLOAD });
        replay().refuse("DELETE", "/api/v1/queue/");

        await queueCleaner.recoverStuckWork();

        expect(await owed()).toHaveLength(1);
    });

    it.each([
        ["by its MusicBrainz id, still being added", { targetMbid: ALBUM_MBID, status: "pending" }],
        ["by its Lidarr album id", { lidarrAlbumId: LIDARR_ALBUM, status: "processing" }],
    ])("sets the album watched, keeping the download, when an active job wants the album again, %s", async (_label, wants) => {
        await owe();
        await prisma.downloadJob.create({ data: { userId: USER, subject: "Again", type: "album", metadata: {}, ...wants } });

        await queueCleaner.recoverStuckWork();

        expect(await owed()).toEqual([]);
        expect(replay().asked.filter((a) => a.path === "/api/v1/album/monitor").map((a) => a.body)).toEqual([
            { albumIds: [LIDARR_ALBUM], monitored: true },
        ]);
        expect(unmonitored()).toEqual([]);
        expect(removedFromQueue()).toEqual([]);
    });

    it("leaves the album watched for a job that wants it again while Lidarr removes the download", async () => {
        await owe();
        replay().whileAsked("DELETE", "/api/v1/queue/", async () => {
            await prisma.downloadJob.create({ data: { userId: USER, subject: "Again", type: "album", status: "pending", targetMbid: ALBUM_MBID, metadata: {} } });
        });

        await queueCleaner.recoverStuckWork();

        expect(removedFromQueue()).toHaveLength(1);
        expect(unmonitored()).toEqual([]);
        expect(await owed()).toEqual([]);
    });

    it("is let go although a job Soulseek carries on wants the album", async () => {
        await owe({ lidarrAlbumId: LIDARR_ALBUM });
        await prisma.downloadJob.create({
            data: { userId: USER, subject: "Carried", type: "album", status: "processing", targetMbid: ALBUM_MBID, metadata: { currentSource: "soulseek" } },
        });

        await queueCleaner.recoverStuckWork();

        expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
        expect(await owed()).toEqual([]);
    });

    it("is dropped, asking Lidarr nothing, once Lidarr is cleanly off", async () => {
        await owe();
        await useNoLidarr();

        await queueCleaner.recoverStuckWork();

        expect(await owed()).toEqual([]);
        expect(replay().asked).toEqual([]);
    });

    it("is kept, asking Lidarr nothing, while Lidarr's settings cannot be read", async () => {
        await owe();
        lidarrService.reinitialize();
        const unreadable = jest.spyOn(systemSettings, "getSystemSettings").mockRejectedValue(new Error("Can't reach database server"));
        const retried = jest.spyOn(simpleDownloadManager, "retryReleasesOwed");

        await queueCleaner.recoverStuckWork();

        expect(unreadable).toHaveBeenCalled();
        await expect(retried.mock.results[0]?.value).resolves.toBe(0);
        expect(await owed()).toHaveLength(1);
        expect(replay().asked).toEqual([]);
    });

    it("is still retried when retrying the stops jobs owe throws", async () => {
        await owe({ lidarrAlbumId: LIDARR_ALBUM });
        const owingStop = jest.spyOn(downloadJobs, "findOwingStop").mockRejectedValue(new Error("database went away"));

        await queueCleaner.recoverStuckWork();

        expect(owingStop).toHaveBeenCalled();
        expect(unmonitored()).toEqual([[LIDARR_ALBUM]]);
        expect(await owed()).toEqual([]);
    });

    it("leaves another debt to its own retry when one throws", async () => {
        await owe({ lidarrAlbumId: 1 });
        await owe({ lidarrAlbumId: LIDARR_ALBUM });
        const unmonitor = lidarrService.unmonitorAlbum.bind(lidarrService);
        jest.spyOn(lidarrService, "unmonitorAlbum").mockImplementation(async (id) => {
            if (id === 1) throw new Error("socket hang up");
            return unmonitor(id);
        });

        await queueCleaner.recoverStuckWork();

        expect(await owed()).toEqual([expect.objectContaining({ lidarrAlbumId: 1 })]);
    });
});
