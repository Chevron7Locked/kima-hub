/**
 * A Lidarr settings save while Kima waits on Lidarr's answer: the request in flight finishes with the client it
 * started with, so the download goes on and each read answers as Lidarr did. Real database; Lidarr answers as it did
 * in a recorded run, and the save lands while one step's request is out.
 */

import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import * as systemSettings from "../../utils/systemSettings";
import { config } from "../../config";
import { sourcePauseController } from "../sourcePauseController";
import { useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import type { ReplayServer } from "../../__tests__/helpers/replayServer";
import { loadScenario, startLidarrReplay, type LidarrReplay, type LidarrScenario } from "../../__tests__/helpers/lidarrReplay";
import type { ReconciliationSnapshot } from "../lidarr";
import { clearDownloads, setUpPipeline, tearDownPipeline } from "./helpers/lidarrPipeline";

jest.setTimeout(60_000);

const USER = "lidarr_save_mid_request_user";
const ARTIST = "Brad Sucks";
const GWAM = { mbid: "d0484284-1ee7-4157-951a-50f003cbcfb4", title: "Guess Who’s a Mess" };
const REMIXED = { mbid: "65fd0a70-9b0b-3828-9879-10e15e0ca660", title: "I Don't Know What I'm Doing Remixed" };
const IDK = { mbid: "10e85e9b-0f07-33d4-a927-18a273f86eca", title: "I Don't Know What I'm Doing" };

let mb: ReplayServer;
let lidarr: LidarrReplay;
let manager: typeof import("../simpleDownloadManager").simpleDownloadManager;
let lidarrService: typeof import("../lidarr").lidarrService;
let useLidarr: typeof import("../../__tests__/helpers/lidarrSettings").useLidarr;

beforeAll(async () => {
    let lidarrModule: typeof import("../lidarr");
    ({ mb, lidarr: lidarrModule, manager, useLidarr } = await setUpPipeline(USER));
    ({ lidarrService } = lidarrModule);
});

afterEach(async () => {
    jest.restoreAllMocks();
    await lidarr?.close();
    await clearDownloads(USER);
});

afterAll(() => tearDownPipeline(USER, mb));

async function scenario(recorded: LidarrScenario): Promise<void> {
    lidarr = await startLidarrReplay(recorded);
    await useLidarr(lidarr.url);
    await redisClient.del(...[GWAM, REMIXED, IDK].map((a) => `mb:rg:${a.mbid}`));
}

/** The settings page saves Lidarr's settings while Kima waits for Lidarr's answer to the first such request. */
function saveWhileAsked(method: string, path: string, save = () => lidarrService.reinitialize()): void {
    let saved = false;
    lidarr.whileAsked(method, path, async () => {
        if (saved) return;
        saved = true;
        save();
    });
}

const seqOf = (run: LidarrScenario, method: string, path: string) =>
    run.exchanges.find((e) => e.method === method && e.path === path)!.seq;

/** Everything before the watcher first read Lidarr's queue or history: the request phase of a recorded run. */
const requestPhase = (run: LidarrScenario) =>
    (run.exchanges.find((e) => e.path.startsWith("/api/v1/queue") || e.path.startsWith("/api/v1/history"))?.seq ?? Infinity) - 1;

async function request(album: { mbid: string; title: string }) {
    const job = await prisma.downloadJob.create({
        data: {
            userId: USER, subject: `${ARTIST} - ${album.title}`, type: "album", targetMbid: album.mbid, status: "pending",
            metadata: { artistName: ARTIST, albumTitle: album.title, downloadType: "library", rootFolderPath: "/music" },
        },
    });
    await manager.startDownload(job.id, ARTIST, album.title, album.mbid);
    return prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
}

const asked = (method: string, path: string) => lidarr.asked.some((a) => a.method === method && a.path === path);

describe("a save while an album is being added", () => {
    const run = loadScenario("not-in-artist-list");

    beforeEach(async () => {
        await scenario(run);
        lidarr.replay(requestPhase(run));
    });

    // The run's search grabbed nothing and no release was found: Lidarr's own reason ends the job.
    const lidarrsReason = `No releases available for "${REMIXED.title}" - indexers found no releases`;

    it("adds the album by its id when the save lands during the album lookup", async () => {
        saveWhileAsked("GET", `/api/v1/album/lookup?term=lidarr:${REMIXED.mbid}`);

        const job = await request(REMIXED);

        expect(asked("POST", "/api/v1/album")).toBe(true);
        expect(job.error).toBe(lidarrsReason);
    });

    it("refreshes the artist and searches when the save lands just before the artist refresh wait", async () => {
        const albumId = (run.exchanges.find((e) => e.method === "POST" && e.path === "/api/v1/album")!.response as any).id;
        saveWhileAsked("GET", `/api/v1/album/${albumId}`);

        const job = await request(REMIXED);

        const commands = lidarr.asked.filter((a) => a.method === "POST" && a.path === "/api/v1/command").map((a) => (a.body as any).name);
        expect(commands).toEqual(["RefreshArtist", "RefreshArtist", "AlbumSearch"]);
        expect(asked("GET", "/api/v1/release?albumId=" + albumId)).toBe(true);
        expect(job.error).toBe(lidarrsReason);
    });
});

describe("a save while Kima waits on Lidarr's search", () => {
    it("keeps polling the search, and the download goes on", async () => {
        const run = loadScenario("complete");
        await scenario(run);
        lidarr.replay(requestPhase(run));
        const search = run.exchanges.find((e) => e.method === "POST" && (e.request as any)?.name === "AlbumSearch")!;
        saveWhileAsked("GET", `/api/v1/command/${(search.response as any).id}`);

        const job = await request(GWAM);

        expect(job.status).toBe("processing");
        expect(job.error).toBeNull();
    });
});

describe("a save between the watcher's search check and the search's finish", () => {
    const run = loadScenario("bundle");
    const searchId = (run.exchanges.find((e) => e.method === "POST" && (e.request as any)?.name === "AlbumSearch")!.response as any).id;
    const albumId = (run.exchanges.find((e) => e.method === "POST" && (e.request as any)?.name === "AlbumSearch")!.request as any).albumIds[0];
    const noQueue: ReconciliationSnapshot = {
        queue: new Map(), queueItems: [], completeAlbumIds: new Set(), completeAlbumMbids: new Set(), fetchedAt: new Date(),
    };

    beforeEach(async () => {
        await scenario(run);
        // Lidarr as it stood just after Kima grabbed the bundle the search's "nothing grabbed" led to.
        lidarr.at(seqOf(run, "POST", "/api/v1/release"));
    });

    const waiting = () =>
        prisma.downloadJob.create({
            data: {
                userId: USER, subject: `${ARTIST} - ${IDK.title}`, type: "album", targetMbid: IDK.mbid, status: "processing",
                attempts: 1, lidarrAlbumId: albumId,
                metadata: { artistName: ARTIST, albumTitle: IDK.title, searchCommandId: searchId, startedAt: new Date().toISOString() },
            },
        });

    it("finishes the search, grabbing the bundle, and the job waits for it", async () => {
        const job = await waiting();
        saveWhileAsked("GET", `/api/v1/command/${searchId}`);

        expect(await manager.checkWaitingJobs(noQueue)).toBe(0);

        expect(asked("POST", "/api/v1/release")).toBe(true);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row.status).toBe("processing");
        expect((row.metadata as any).searchCommandId).toBeUndefined();
        expect((row.metadata as any).searchFinishedAt).toEqual(expect.any(String));
    });

    it("leaves the job waiting on its search when the saved settings cannot be read", async () => {
        const job = await waiting();
        let unreadable: jest.SpyInstance | undefined;
        saveWhileAsked("GET", `/api/v1/command/${searchId}`, () => {
            lidarrService.reinitialize();
            unreadable = jest.spyOn(systemSettings, "getSystemSettings").mockRejectedValueOnce(new Error("Can't reach database server"));
        });

        expect(await manager.checkWaitingJobs(noQueue)).toBe(0);

        expect(unreadable).toHaveBeenCalled();

        expect(asked("POST", "/api/v1/release")).toBe(false);
        const row = await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } });
        expect(row.status).toBe("processing");
        expect((row.metadata as any).searchCommandId).toBe(searchId);
    });
});

describe("a save during a read that asks Lidarr twice", () => {
    it("marks a failed download failed at Lidarr", async () => {
        const run = loadScenario("junk-removed");
        await scenario(run);
        const failed = run.exchanges.find((e) => e.method === "POST" && e.path.startsWith("/api/v1/history/failed/"))!;
        lidarr.at(failed.seq);
        const grabs = run.exchanges.find((e) => e.seq < failed.seq && e.path.startsWith("/api/v1/history?") && e.path.includes("eventType=1"))!;
        const downloadId = new URLSearchParams(grabs.path.split("?")[1]).get("downloadId")!;
        saveWhileAsked("GET", "/api/v1/history?");

        expect(await lidarrService.markDownloadFailed(downloadId)).toBe(true);
        expect(asked("POST", failed.path)).toBe(true);
    });

    it("reads the artists that carry Discover's tag", async () => {
        await scenario(loadScenario("discover-sort"));
        saveWhileAsked("GET", "/api/v1/tag");

        const tagged = await lidarrService.readDiscoveryTaggedArtists();

        expect(tagged?.map((a) => a.artistName)).toEqual([ARTIST]);
    });

    it("takes a tag off an artist", async () => {
        const recorded = loadScenario("discover-clear-delete");
        const read = recorded.exchanges.find((e) => e.method === "GET" && e.path === "/api/v1/artist/1108")!;
        // The run never wrote the artist: Lidarr answers a PUT with 202 and the resource as saved, as the album PUT in
        // the "complete" run does.
        await scenario({
            ...recorded,
            exchanges: [
                ...recorded.exchanges,
                { ...read, seq: read.seq + 0.5, method: "PUT", request: null, status: 202, response: { ...(read.response as any), tags: [] } },
            ],
        });
        saveWhileAsked("GET", "/api/v1/artist/1108");

        expect(await lidarrService.removeTagsFromArtist(1108, [24])).toBe(true);
        const put = lidarr.asked.find((a) => a.method === "PUT" && a.path === "/api/v1/artist/1108");
        expect((put?.body as any)?.tags).toEqual([]);
    });
});

describe("a save while the watcher checks Lidarr is not paused", () => {
    it("still reads Lidarr's queue and albums for that cycle", async () => {
        const run = loadScenario("bundle");
        await scenario(run);
        lidarr.at(seqOf(run, "GET", "/api/v1/album"));
        const paused = jest.spyOn(sourcePauseController, "isPaused").mockImplementation(async () => {
            lidarrService.reinitialize();
            return false;
        });

        const snapshot = await lidarrService.getReconciliationSnapshot();

        expect(paused).toHaveBeenCalledWith("lidarr");
        expect(snapshot).not.toBeNull();
        expect(asked("GET", "/api/v1/album")).toBe(true);
    });
});

describe("the artist list after a save to another Lidarr", () => {
    const names = async () => (await lidarrService.getArtists()).map((a) => a.artistName);
    // The "complete" run's Lidarr held no artist when Kima first read its artist list.
    const otherLidarr = async () => {
        const empty = loadScenario("complete");
        const next = await startLidarrReplay(empty);
        next.at(seqOf(empty, "GET", "/api/v1/artist"));
        return next;
    };

    it("is read from the Lidarr now saved, not the one read before", async () => {
        await scenario(loadScenario("discover-sort"));
        expect(await names()).toEqual([ARTIST]);

        const first = lidarr;
        lidarr = await otherLidarr();
        await first.close();
        await useLidarr(lidarr.url);

        expect(await names()).toEqual([]);
    });

    it("is read from the Lidarr now saved when the save lands while the old list is read", async () => {
        await scenario(loadScenario("discover-sort"));
        const first = lidarr;
        let saved = false;
        first.whileAsked("GET", "/api/v1/artist", async () => {
            if (saved) return;
            saved = true;
            lidarr = await otherLidarr();
            await useLidarr(lidarr.url);
        });

        expect(await names()).toEqual([ARTIST]);
        await first.close();

        expect(await names()).toEqual([]);
    });
});

describe("Lidarr set in the environment, after a save that leaves it off in the settings", () => {
    it("is still reached", async () => {
        await scenario(loadScenario("discover-sort"));
        jest.replaceProperty(config, "lidarr", { url: lidarr.url, apiKey: "recorded-scenario", enabled: true });

        await useNoLidarr();

        expect((await lidarrService.getArtists()).map((a) => a.artistName)).toEqual([ARTIST]);
    });
});
