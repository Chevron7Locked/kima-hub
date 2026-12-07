/**
 * A download job settled before its acquisition starts (a Discover cancel failed it while the generation was still
 * working through its albums) starts nothing: neither Lidarr nor Soulseek is asked for the album, and the job keeps
 * the cancel. It answers as stopped, so no caller counts or logs it as a failure of its own. Real database and
 * download manager; Lidarr, Soulseek and MusicBrainz are stubbed.
 */
import { prisma } from "../../utils/db";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { soulseekService } from "../soulseek";
import { lidarrService } from "../lidarr";
import { musicBrainzService } from "../musicbrainz";
import { acquisitionService } from "../acquisitionService";

const USER = "acquisition_settled_job_user";
const MBID = "d0484284-1ee7-4157-951a-50f003cbcfb4";
const REQUEST = { artistName: "Brad Sucks", albumTitle: "Guess Who's a Mess", mbid: MBID };

let batchId: string;
let jobId: string;
let addAlbum: jest.SpyInstance;
let soulseekDownload: jest.SpyInstance;

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

beforeEach(async () => {
    addAlbum = jest.spyOn(lidarrService, "addAlbum").mockResolvedValue({ id: 99, foreignAlbumId: MBID } as never);
    soulseekDownload = jest.spyOn(soulseekService, "searchAndDownloadAlbum").mockResolvedValue({ successful: 0, failed: 0, files: [] } as never);
    jest.spyOn(soulseekService, "isSetUp").mockResolvedValue(true);
    jest.spyOn(soulseekService, "isAvailable").mockResolvedValue(true);
    jest.spyOn(musicBrainzService, "getReleaseGroup").mockResolvedValue({ kind: "absent" } as never);
    const batch = await prisma.discoveryBatch.create({
        data: { userId: USER, weekStart: new Date(), targetSongCount: 1, status: "failed", errorMessage: "Cancelled by user" },
    });
    batchId = batch.id;
    const job = await prisma.downloadJob.create({
        data: {
            userId: USER, subject: "Brad Sucks - Guess Who's a Mess", type: "album", status: "failed",
            error: "Cancelled by user", targetMbid: MBID, discoveryBatchId: batch.id,
            metadata: { albumTitle: REQUEST.albumTitle, artistName: REQUEST.artistName, albumMbid: MBID },
        },
    });
    jobId = job.id;
});

afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.discoveryBatch.deleteMany({ where: { userId: USER } });
});

const context = () => ({ userId: USER, discoveryBatchId: batchId, existingJobId: jobId });

async function expectStillCancelled() {
    expect(await prisma.downloadJob.findUniqueOrThrow({ where: { id: jobId } }))
        .toMatchObject({ status: "failed", error: "Cancelled by user", lidarrAlbumId: null });
}

it("asks Lidarr for nothing", async () => {
    const result = await (acquisitionService as any).acquireAlbumViaLidarr(REQUEST, context());

    expect(result).toMatchObject({ success: false, stopped: true, downloadJobId: jobId });
    expect(addAlbum).not.toHaveBeenCalled();
    await expectStillCancelled();
});

it("asks Soulseek for nothing", async () => {
    const result = await (acquisitionService as any).acquireAlbumViaSoulseek(REQUEST, context());

    expect(result).toMatchObject({ success: false, stopped: true, downloadJobId: jobId });
    expect(soulseekDownload).not.toHaveBeenCalled();
    await expectStillCancelled();
});
