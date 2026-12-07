/**
 * A restart in the middle of a tray retry's loop leaves no week downloading with nothing to start it: the start sweep
 * (`failInterrupted`) fails the retry's pending jobs, and each settle tells the week, which ends through the one
 * failed-week ending, or moves on to its scan when an album had landed. A job Lidarr holds is left to Lidarr, so the
 * week keeps waiting for it. Real database; the scan queue and the ending's artist pass are stood in for.
 */
import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import * as downloadJobs from "../downloads/jobs";
import { connectJobOwners } from "../downloads/owners";
import * as discoverArtistCleanup from "../discovery/discoverArtistCleanup";
import { requestScan } from "../../workers/scanRequest";

jest.mock("../../workers/scanRequest", () => ({ requestScan: jest.fn().mockResolvedValue(undefined) }));

jest.setTimeout(30_000);

const USER = "zz_discover_retry_restart_user";
const WEEK = new Date("2026-10-05T00:00:00.000Z");

beforeAll(async () => {
    connectJobOwners();
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

beforeEach(() => {
    jest.spyOn(discoverArtistCleanup, "removeDiscoverArtists").mockResolvedValue({ removed: 0, kept: 0, failed: [] });
});

afterEach(async () => {
    await downloadJobs.whenIdle();
    jest.restoreAllMocks();
    (requestScan as jest.Mock).mockClear();
    await prisma.unavailableAlbum.deleteMany({ where: { userId: USER } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

const retryWeek = (total: number) =>
    prisma.discoveryBatch.create({
        data: { userId: USER, weekStart: WEEK, targetSongCount: total, totalAlbums: total, status: "downloading" },
    });

const albumJob = (batchId: string, title: string, status: string, data: Record<string, unknown> = {}) =>
    prisma.downloadJob.create({
        data: {
            userId: USER, discoveryBatchId: batchId, type: "album", status, subject: `Aphex Twin - ${title}`,
            targetMbid: `zz-retry-restart-${title}`,
            metadata: { downloadType: "discovery", artistName: "Aphex Twin", albumTitle: title, retryOfUnavailable: true },
            ...data,
        },
    });

const restart = async () => {
    await downloadJobs.failInterrupted();
    await downloadJobs.whenIdle();
};
const batchRow = (id: string) => prisma.discoveryBatch.findUniqueOrThrow({ where: { id } });
const statuses = async (batchId: string) =>
    (await prisma.downloadJob.findMany({ where: { discoveryBatchId: batchId }, orderBy: { subject: "asc" } })).map((j) => j.status);

it("fails the pending jobs of a retry week and ends the week failed, with each album recorded unavailable", async () => {
    const week = await retryWeek(2);
    await albumJob(week.id, "Drukqs", "pending");
    await albumJob(week.id, "Windowlicker", "pending");

    await restart();

    expect(await statuses(week.id)).toEqual(["failed", "failed"]);
    expect(await batchRow(week.id)).toMatchObject({ status: "failed", errorMessage: "All downloads failed", failedAlbums: 2 });
    expect(await prisma.unavailableAlbum.count({ where: { userId: USER, weekStartDate: WEEK } })).toBe(2);
});

it("moves a retry week with an album already landed on to its scan, the rest failed", async () => {
    const week = await retryWeek(2);
    await albumJob(week.id, "Drukqs", "completed");
    await albumJob(week.id, "Windowlicker", "pending");

    await restart();

    expect(await statuses(week.id)).toEqual(["completed", "failed"]);
    expect(await batchRow(week.id)).toMatchObject({ status: "scanning", completedAlbums: 1, failedAlbums: 1 });
    expect(requestScan).toHaveBeenCalledWith(expect.objectContaining({ discoveryBatchId: week.id }));
});

it("leaves an album Lidarr holds to Lidarr, so the week keeps waiting for it, with the pending one failed", async () => {
    const week = await retryWeek(2);
    await albumJob(week.id, "Drukqs", "processing", { lidarrAlbumId: 41 });
    await albumJob(week.id, "Windowlicker", "pending");

    await restart();

    expect(await statuses(week.id)).toEqual(["processing", "failed"]);
    expect((await batchRow(week.id)).status).toBe("downloading");
});

it("leaves a job held for Lidarr pending, and fails a Soulseek job that was under way", async () => {
    const week = await retryWeek(2);
    await albumJob(week.id, "Drukqs", "pending", {
        metadata: { downloadType: "discovery", artistName: "Aphex Twin", albumTitle: "Drukqs", retryOfUnavailable: true, waitingForLidarr: true },
    });
    await albumJob(week.id, "Windowlicker", "processing");

    await restart();

    expect(await statuses(week.id)).toEqual(["pending", "failed"]);
    expect((await batchRow(week.id)).status).toBe("downloading");
});

it("ends a week whose held job was resumed when the restart came, with nothing left for a sweep to find", async () => {
    const week = await retryWeek(2);
    const held = await albumJob(week.id, "Drukqs", "processing", { lidarrAlbumId: 41 });
    await downloadJobs.hold([held]);
    await downloadJobs.resume([held]);
    await albumJob(week.id, "Windowlicker", "processing");

    await restart();

    expect(await statuses(week.id)).toEqual(["failed", "failed"]);
    expect(await batchRow(week.id)).toMatchObject({ status: "failed", errorMessage: "All downloads failed", failedAlbums: 2 });
    expect(await prisma.unavailableAlbum.count({ where: { userId: USER, weekStartDate: WEEK } })).toBe(2);
});
