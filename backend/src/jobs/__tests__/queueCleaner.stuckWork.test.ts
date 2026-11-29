/**
 * Stuck work is recovered whatever the download source: with no Lidarr set up at
 * all, a Spotify import stuck scanning past its deadline is failed and a Discover
 * batch stuck past its deadline is closed. Real database.
 */

import { prisma } from "../../utils/db";
import { invalidateSystemSettingsCache } from "../../utils/systemSettings";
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
        stop = jest.spyOn(simpleDownloadManager, "cancelJobs").mockResolvedValue(undefined as never);
    });

    afterEach(async () => {
        stop.mockRestore();
        await downloadJobs.whenIdle();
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
