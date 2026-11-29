/**
 * The playlist import routes: a bad body is a 400 on every route, an import starts only from the caller's own finished
 * preview (both the web and the app make one first), and an import job answers only its owner. The import service is
 * stood in for; the routes are real.
 */
jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (req: any, _res: any, next: any) => {
        req.user = { id: req.headers["x-user"] || "me", role: "admin" };
        next();
    },
}));
// The M3U upload allows five a minute per address; this file makes more than that from one.
jest.mock("../../middleware/rateLimiter", () => ({
    createRateLimiter: () => (_req: any, _res: any, next: any) => next(),
}));
const mockService = {
    startPreviewJob: jest.fn(),
    getPreviewResult: jest.fn(),
    quickImport: jest.fn(),
    startImport: jest.fn(),
    getUserJobs: jest.fn(),
    refreshJobMatches: jest.fn(),
    cancelJob: jest.fn(),
    importFromM3U: jest.fn(),
};
const mockGetImportJob = jest.fn();
jest.mock("../../services/playlistImport", () => ({
    ...jest.requireActual("../../services/playlistImport/reading"),
    ...jest.requireActual("../../services/playlistImport/albumChoice"),
    playlistImportService: mockService,
    getImportJob: (...a: unknown[]) => mockGetImportJob(...a),
}));

import express from "express";
import request from "supertest";
import spotifyRoutes from "../spotify";
import { mountAsServer } from "./helpers/serverMount";
import { expectLog } from "../../__tests__/helpers/expectedLogs";

const app = mountAsServer(express().use(express.json()), "/spotify", spotifyRoutes, "/api/spotify");
const PREVIEW = { playlist: { id: "pl", name: "Mix" }, matches: [] };
const importBody = { spotifyPlaylistId: "pl", playlistName: "Mix", albumMbidsToDownload: [], previewJobId: "pv-1" };

beforeEach(() => {
    jest.clearAllMocks();
    mockService.getPreviewResult.mockResolvedValue({ status: "completed", preview: PREVIEW, userId: "me" });
    mockService.startImport.mockResolvedValue({ id: "job-1", status: "pending" });
    mockService.startPreviewJob.mockResolvedValue({ jobId: "pv-2" });
    mockService.quickImport.mockResolvedValue({ jobId: "job-q" });
    mockService.refreshJobMatches.mockResolvedValue({ added: 2, total: 5 });
    mockService.cancelJob.mockResolvedValue({ playlistCreated: false, playlistId: null, tracksMatched: 0 });
    mockGetImportJob.mockResolvedValue({ id: "job-1", userId: "me", status: "processing" });
});

describe("a bad body", () => {
    it.each([
        ["/spotify/preview/start", { url: 42 }],
        ["/spotify/import/quick", {}],
        ["/spotify/import", { playlistName: "Mix" }],
    ])("is a 400 at %s", async (path, body) => {
        const res = await request(app).post(path).send(body);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("Invalid request");
    });
});

const NOT_MUSIC_LINKS = [
    "https://youtube.com.evil.invalid/playlist?list=x",
    "https://notyoutube.com/watch?v=abc",
    "https://music.youtube.com.evil.invalid/playlist?list=x",
    "https://youtube.com@evil.invalid/",
    "https://evil.invalid/?u=youtube.com",
    "https://evil.invalid/spotify.com/playlist/x",
    "https://evil.invalid/deezer.com/playlist/1",
    "file:///etc/passwd",
    "ftp://youtube.com/x",
    "javascript:alert(1)",
    "https://",
];
const INVALID_URL = "Invalid URL. Supported: Spotify, Deezer, YouTube, SoundCloud, Mixcloud.";

describe("POST /spotify/preview/start", () => {
    it.each(NOT_MUSIC_LINKS)("refuses %s without starting a job", async (url) => {
        const res = await request(app).post("/spotify/preview/start").send({ url });
        expect(res.status).toBe(400);
        expect(mockService.startPreviewJob).not.toHaveBeenCalled();
    });

    it("answers a refused address with the invalid-URL text", async () => {
        const res = await request(app).post("/spotify/preview/start").send({ url: "https://youtube.com.evil.invalid/playlist?list=x" });
        expect(res.body).toEqual({ error: INVALID_URL });
    });
});

describe("POST /spotify/import/quick refuses what is not a music link", () => {
    it.each(NOT_MUSIC_LINKS)("%s", async (url) => {
        const res = await request(app).post("/spotify/import/quick").send({ url });
        expect(res.status).toBe(400);
        expect(mockService.quickImport).not.toHaveBeenCalled();
    });

    it("with the invalid-URL text", async () => {
        const res = await request(app).post("/spotify/import/quick").send({ url: "https://youtube.com.evil.invalid/playlist?list=x" });
        expect(res.body).toEqual({ error: INVALID_URL });
    });
});

describe("a music link on a site nothing imports from", () => {
    it.each([
        "https://music.apple.com/us/playlist/x/pl.123",
        "https://tidal.com/browse/playlist/abc",
        "https://artist.bandcamp.com/album/x",
        "https://artist.bandcamp.com/track/x",
    ])("%s is refused on both routes", async (url) => {
        expect((await request(app).post("/spotify/preview/start").send({ url })).status).toBe(400);
        expect((await request(app).post("/spotify/import/quick").send({ url })).status).toBe(400);
        expect(mockService.startPreviewJob).not.toHaveBeenCalled();
        expect(mockService.quickImport).not.toHaveBeenCalled();
    });
});

describe("POST /spotify/preview/start takes each site it imports from", () => {
    it.each([
        "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
        "https://www.deezer.com/en/playlist/1313621735",
        "https://www.youtube.com/playlist?list=PL123",
        "https://music.youtube.com/playlist?list=OLAK5",
        "https://youtu.be/abc",
        "https://on.soundcloud.com/abc123",
        "https://www.mixcloud.com/someone/playlists/mix/",
    ])("%s", async (url) => {
        await request(app).post("/spotify/preview/start").send({ url }).expect(200);
        expect(mockService.startPreviewJob).toHaveBeenCalledWith(url, "me");
    });
});

describe("POST /spotify/import/quick address shapes", () => {
    it.each([
        "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
        "https://www.deezer.com/playlist/1313621735",
        "https://www.youtube.com/playlist?list=PL123",
        "https://www.youtube.com/watch?v=abc&list=PL123",
        "https://m.youtube.com/watch?v=abc",
        "https://music.youtube.com/playlist?list=OLAK5",
        "https://youtu.be/abc",
        "https://soundcloud.com/artist/sets/mix",
        "https://on.soundcloud.com/abc123",
        "https://www.mixcloud.com/someone/playlists/mix/",
    ])("takes %s", async (url) => {
        await request(app).post("/spotify/import/quick").send({ url }).expect(200);
        expect(mockService.quickImport).toHaveBeenCalledWith(url, "me", undefined);
    });

    it.each([
        "https://open.spotify.com/album/abc",
        "https://open.spotify.com/track/abc",
        "https://www.deezer.com/en/playlist/1313621735",
        "https://www.deezer.com/album/1",
        "https://www.youtube.com/channel/abc",
        "https://www.youtube.com/?next=/playlist",
    ])("refuses %s", async (url) => {
        expect((await request(app).post("/spotify/import/quick").send({ url })).status).toBe(400);
        expect(mockService.quickImport).not.toHaveBeenCalled();
    });
});

describe("the address the import service is given", () => {
    it("is the parsed one, on both routes", async () => {
        await request(app).post("/spotify/preview/start").send({ url: "https://youtu.be\\@evil.invalid/abc" }).expect(200);
        expect(mockService.startPreviewJob).toHaveBeenCalledWith("https://youtu.be/@evil.invalid/abc", "me");
        await request(app).post("/spotify/import/quick").send({ url: "https://youtu.be\\@evil.invalid/abc" }).expect(200);
        expect(mockService.quickImport).toHaveBeenCalledWith("https://youtu.be/@evil.invalid/abc", "me", undefined);
    });
});

describe("POST /spotify/import", () => {
    it("starts from the caller's finished preview", async () => {
        const res = await request(app).post("/spotify/import").send(importBody).expect(200);
        expect(res.body).toEqual({ jobId: "job-1", status: "pending", message: "Import started" });
        expect(mockService.startImport).toHaveBeenCalledWith("me", "pl", "Mix", [], PREVIEW);
    });

    it("needs a preview: one is never built here", async () => {
        const { previewJobId: _, ...withoutPreview } = importBody;
        const res = await request(app).post("/spotify/import").send({ ...withoutPreview, url: "https://open.spotify.com/playlist/pl" });
        expect(res.status).toBe(400);
        expect(mockService.startPreviewJob).not.toHaveBeenCalled();
        expect(mockService.startImport).not.toHaveBeenCalled();
    });

    it("refuses a preview that is not finished, and someone else's", async () => {
        mockService.getPreviewResult.mockResolvedValueOnce({ status: "pending" });
        expect((await request(app).post("/spotify/import").send(importBody)).status).toBe(400);
        mockService.getPreviewResult.mockResolvedValueOnce({ status: "completed", preview: PREVIEW, userId: "someone" });
        expect((await request(app).post("/spotify/import").send(importBody)).status).toBe(403);
        expect(mockService.startImport).not.toHaveBeenCalled();
    });
});

describe("POST /spotify/import with albums chosen", () => {
    const withAlbum = { ...PREVIEW, albumsToDownload: [{ albumMbid: "mbid-a", spotifyAlbumId: "sp-a", tracksNeeded: [] }] };
    beforeEach(() => mockService.getPreviewResult.mockResolvedValue({ status: "completed", preview: withAlbum, userId: "me" }));

    it("starts with albums its preview lists, by MusicBrainz or Spotify id", async () => {
        await request(app).post("/spotify/import").send({ ...importBody, albumMbidsToDownload: ["mbid-a", "sp-a"] }).expect(200);
        expect(mockService.startImport).toHaveBeenCalled();
    });

    it("answers with the job's album and song counts, so the page shows what this import fetches", async () => {
        mockService.startImport.mockResolvedValueOnce({ id: "job-1", status: "pending", albumsTotal: 1, tracksDownloadable: 3 });
        const res = await request(app).post("/spotify/import").send({ ...importBody, albumMbidsToDownload: ["mbid-a"] });
        expect(res.body).toEqual({ jobId: "job-1", status: "pending", message: "Import started", albumsTotal: 1, tracksDownloadable: 3 });
    });

    it("refuses an album its preview does not list, and starts nothing", async () => {
        const res = await request(app).post("/spotify/import").send({ ...importBody, albumMbidsToDownload: ["mbid-a", "nope"] });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("Some chosen albums are not in this preview. Please generate a new preview.");
        expect(mockService.startImport).not.toHaveBeenCalled();
    });
});

describe("POST /spotify/import/quick", () => {
    it("takes a playlist address and refuses anything else", async () => {
        await request(app).post("/spotify/import/quick").send({ url: "https://open.spotify.com/playlist/abc" }).expect(200);
        await request(app).post("/spotify/import/quick").send({ url: "https://example.com/playlist/abc" }).expect(400);
        expect(mockService.quickImport).toHaveBeenCalledTimes(1);
    });
});

describe("an import job", () => {
    it.each([
        ["get", "/spotify/import/job-1/status"],
        ["post", "/spotify/import/job-1/refresh"],
        ["post", "/spotify/import/job-1/cancel"],
    ] as const)("answers its owner at %s %s, refuses others, and is 404 when gone", async (method, path) => {
        expect((await request(app)[method](path)).status).toBe(200);
        expect((await request(app)[method](path).set("x-user", "someone")).status).toBe(403);
        mockGetImportJob.mockResolvedValueOnce(null);
        expect((await request(app)[method](path)).status).toBe(404);
    });

    it("refresh and cancel say what they did", async () => {
        expect((await request(app).post("/spotify/import/job-1/refresh")).body).toEqual({ message: "Added 2 newly downloaded track(s)", added: 2, total: 5 });
        expect((await request(app).post("/spotify/import/job-1/cancel")).body).toEqual({ message: "Import cancelled.", playlistId: null, tracksMatched: 0 });
    });
});

describe("POST /spotify/import/m3u reads the file's bytes the way a playlist file is read", () => {
    const LINE = "Beyoncé/Lemonade/Hold Up.flac";
    const upload = (bytes: Buffer, name = "mix.m3u") =>
        request(app).post("/spotify/import/m3u").field("playlistName", "Mix").attach("file", bytes, name);
    const pathsRead = () => (mockService.importFromM3U.mock.calls[0][2] as { filePath: string }[]).map((e) => e.filePath);

    beforeEach(() => {
        mockService.importFromM3U.mockResolvedValue({ playlistId: "p", matched: 1, unmatched: 0, total: 1 });
    });

    it("reads UTF-8 as UTF-8", async () => {
        expect((await upload(Buffer.from(`#EXTM3U\n${LINE}\n`, "utf-8"), "mix.m3u8")).status).toBe(200);
        expect(pathsRead()).toEqual([LINE]);
    });

    it("reads a file with a UTF-8 byte order mark as UTF-8, the mark dropped", async () => {
        const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${LINE}\n`, "utf-8")]);
        expect((await upload(bytes)).status).toBe(200);
        expect(pathsRead()).toEqual([LINE]);
    });

    it("reads a file that is not valid UTF-8 as Latin-1 (Windows-1252)", async () => {
        // "é" is the single byte 0xE9 here, and 0x92 is Windows-1252's right single quote.
        const bytes = Buffer.concat([Buffer.from("Beyonc"), Buffer.from([0xe9]), Buffer.from("/Don"), Buffer.from([0x92]), Buffer.from("t.flac\n")]);
        expect((await upload(bytes)).status).toBe(200);
        expect(pathsRead()).toEqual(["Beyoncé/Don’t.flac"]);
    });

    it("reads a UTF-16 file with a byte order mark", async () => {
        const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${LINE}\r\n`, "utf16le")]);
        expect((await upload(bytes)).status).toBe(200);
        expect(pathsRead()).toEqual([LINE]);
    });

    it("still refuses a file with a null byte", async () => {
        const res = await upload(Buffer.from("a\0b.flac\n"));
        expect(res.status).toBe(400);
        expect(mockService.importFromM3U).not.toHaveBeenCalled();
    });
});

describe("POST /spotify/import/m3u refuses a file in words of its own, and keeps the parser's and uploader's text in the log", () => {
    const upload = (bytes: Buffer, name = "mix.m3u") =>
        request(app).post("/spotify/import/m3u").field("playlistName", "Mix").attach("file", bytes, name);

    it("says only .m3u and .m3u8 files are accepted for another kind of file", async () => {
        const logged = expectLog("warn");

        const res = await upload(Buffer.from("x"), "mix.txt");

        expect([res.status, res.body]).toEqual([400, { error: "Only .m3u and .m3u8 files are accepted" }]);
        expect(logged.mock.calls.map((c) => String(c[0])).some((l) => l.includes("[InvalidRequest]"))).toBe(true);
    });

    it("says a file over 1 MB is too large, without the uploader's own text", async () => {
        const logged = expectLog("warn");

        const res = await upload(Buffer.alloc(1024 * 1024 + 10, "a"));

        expect([res.status, res.body]).toEqual([400, { error: "That file is larger than 1 MB" }]);
        expect(logged.mock.calls.map((c) => String(c[0])).some((l) => l.includes("File too large"))).toBe(true);
    });

    it("says an upload that cannot be read could not be read, whatever the uploader said", async () => {
        const logged = expectLog("warn");

        const res = await request(app)
            .post("/spotify/import/m3u")
            .field("playlistName", "Mix")
            .attach("surprise-field-name", Buffer.from("#EXTM3U\n"), "mix.m3u");

        expect([res.status, res.body]).toEqual([400, { error: "The upload could not be read" }]);
        expect(logged.mock.calls.map((c) => String(c[0])).some((l) => l.includes("LIMIT_UNEXPECTED_FILE"))).toBe(true);
    });

    it("gives a file with a null byte a fixed answer, and logs the parser's reason", async () => {
        const logged = expectLog("warn");

        const res = await upload(Buffer.from("a\0b.flac\n"));

        expect([res.status, res.body]).toEqual([400, { error: "That file is not a text playlist" }]);
        expect(logged.mock.calls.map((c) => String(c[0])).some((l) => l.includes("null bytes"))).toBe(true);
    });

    it("tells a parser refusal by its type: a plain error that only says the same words is a server fault", async () => {
        expectLog("error");
        mockService.importFromM3U.mockRejectedValueOnce(new Error("M3U file exceeds maximum of 3 entries"));

        const res = await upload(Buffer.from("a/b/1.flac\n"));

        expect(res.status).toBe(500);
    });

    it("gives a playlist with too many songs a fixed answer, and logs the parser's reason", async () => {
        const logged = expectLog("warn");

        const res = await upload(Buffer.from(Array.from({ length: 10001 }, (_v, i) => `a/b/${i}.flac`).join("\n")));

        expect([res.status, res.body]).toEqual([400, { error: "That playlist has too many songs" }]);
        expect(logged.mock.calls.map((c) => String(c[0])).some((l) => l.includes("exceeds maximum"))).toBe(true);
    });
});
