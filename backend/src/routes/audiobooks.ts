import { Router, type Request, type Response } from "express";
import * as fs from "fs";
import { logger } from "../utils/logger";
import { invalidRequest, safeError, UserFacingError } from "../utils/errors";
import { z } from "zod";

const searchQuery = z.object({ q: z.string().min(1) });
/** `?trackIndex=`: the first file when absent or blank, file 1 when it is not a number. */
const streamQuery = z.object({
    trackIndex: z
        .string()
        .optional()
        .transform((raw) => (raw === undefined || raw === "" ? undefined : parseInt(raw, 10) || 1)),
});
/** A progress save. A length that is not a number is read as 0, and a negative one as 0. */
const progressBody = z.object({
    currentTime: z.number().min(0),
    duration: z.number().transform((seconds) => Math.max(seconds, 0)).catch(0),
    isFinished: z.boolean().optional().transform((finished) => finished === true),
});
const progressAnswer = (error: z.ZodError) =>
    error.issues.some((issue) => issue.path[0] === "isFinished")
        ? "isFinished must be true or false"
        : "currentTime must be a number of seconds, 0 or more";
import { audiobookCacheService } from "../services/audiobookCache";
import { audiobookshelfService } from "../services/audiobookshelf";
import { prisma } from "../utils/db";
import { getSystemSettings } from "../utils/systemSettings";
import { config } from "../config";
import { resolveWithinMusicRoot } from "./library/trackPath";
import { artistSortName } from "../services/artistIdentity";
import { upstreamHeader } from "../utils/upstreamHeaders";
import { audiobookCoverAddress, coverCacheControl, readPicture, versionOfFile } from "../services/imageStorage";
import { sendStoredFile } from "../utils/sendStoredFile";
import { runAsRequestWork } from "../utils/stopCheck";
import type { Audiobook, AudiobookProgress } from "@prisma/client";

/** Access-Control-Allow-Origin for a cover or stream response, from the same allowlist as the global CORS middleware.
 * Returns `fallback` with no Origin header, null for a disallowed origin (omit the CORS headers then). Shared with
 * routes/podcasts.ts. */
export function resolveCorsOrigin(
    reqOrigin: string | undefined,
    fallback: string = "*"
): string | null {
    if (!reqOrigin) return fallback;
    if (config.allowedOrigins === true || config.nodeEnv === "development") {
        return reqOrigin;
    }
    if (Array.isArray(config.allowedOrigins)) {
        if (config.allowedOrigins.length === 0) {
            // No restriction configured - self-hosted default (matches global CORS)
            return reqOrigin;
        }
        return config.allowedOrigins.includes(reqOrigin) ? reqOrigin : null;
    }
    return null;
}

const router = Router();

const NOT_ENABLED = "Audiobookshelf not enabled";

async function audiobookshelfOn(): Promise<boolean> {
    const settings = await getSystemSettings();
    return Boolean(settings?.audiobookshelfEnabled);
}

/** Progress writes answer 400 `{ error }`, as sync does, while Audiobookshelf is off. Replies itself when it is. */
async function progressWritable(res: Response): Promise<boolean> {
    if (await audiobookshelfOn()) return true;
    res.status(400).json({ error: NOT_ENABLED });
    return false;
}

/** The lists answer an empty 200 while Audiobookshelf is off. Replies itself when it is. */
async function listReadable(res: Response): Promise<boolean> {
    if (await audiobookshelfOn()) return true;
    res.status(200).json([]);
    return false;
}

// The id goes into requests made with Audiobookshelf's key, and Express has already decoded any %2F in it: only
// what an Audiobookshelf id can be (letters, digits, "_", "-") is let through.
router.param("id", (_req, res, next, id: string) => {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
        return res.status(404).json({ error: "Audiobook not found" });
    }
    next();
});

/** The progress sub-object every audiobook response carries, in one shape. */
function progressDto(progress: AudiobookProgress) {
    return {
        currentTime: progress.currentTime,
        progress:
            progress.duration > 0
                ? (progress.currentTime / progress.duration) * 100
                : 0,
        isFinished: progress.isFinished,
        lastPlayedAt: progress.lastPlayedAt,
    };
}

/** One audiobook row as the clients read it; the series sub-object rides along. */
function toAudiobookDto(book: Audiobook, progress: AudiobookProgress | null) {
    return {
        id: book.id,
        title: book.title,
        author: book.author || "Unknown Author",
        narrator: book.narrator,
        description: book.description,
        // The cover route finds the file on disk even when localCoverPath is not set. The address carries a version,
        // so a cover that changed is a new address and the old one can be kept for good.
        coverUrl: audiobookCoverAddress(book),
        duration: book.duration || 0,
        libraryId: book.libraryId,
        series: book.series
            ? {
                  name: book.series,
                  // Article-stripped series name for client-side series sorting;
                  // computed per response because nothing sorts by it in SQL.
                  sortName: artistSortName(book.series),
                  sequence: book.seriesSequence || "1",
              }
            : null,
        genres: book.genres || [],
        ...(book.tracksJson != null && { tracks: book.tracksJson }),
        ...(book.numTracks != null && { trackCount: book.numTracks }),
        progress: progress ? progressDto(progress) : null,
    };
}

/** GET /audiobooks/continue-listening
 * Get audiobooks the user is currently listening to (for "Continue Listening" section)
 * NOTE: This must come BEFORE the /:id route to avoid matching "continue-listening" as an ID */
router.get(
    "/continue-listening",
    async (req, res) => {
        try {
            if (!(await listReadable(res))) return;

            const recentProgress = await prisma.audiobookProgress.findMany({
                where: {
                    userId: req.user!.id,
                    isFinished: false,
                    currentTime: {
                        gt: 0,
                    },
                },
                orderBy: {
                    lastPlayedAt: "desc",
                },
                take: 10,
            });

            // The cover is the book's own address, the one every other audiobook list sends; a book gone from the
            // library has none.
            const books = await prisma.audiobook.findMany({
                where: { id: { in: recentProgress.map((p) => p.audiobookshelfId) } },
                select: { id: true, localCoverPath: true, coverUrl: true, coverVersion: true },
            });
            const bookById = new Map(books.map((b) => [b.id, b]));
            const transformed = recentProgress.map((progress) => {
                const book = bookById.get(progress.audiobookshelfId);
                return {
                    ...progress,
                    coverUrl: book ? audiobookCoverAddress(book) : null,
                };
            });

            res.json(transformed);
        } catch (error) {
            safeError(res, "Failed to fetch continue listening", error);
        }
    }
);

/** POST /audiobooks/sync
 * Manually trigger audiobook sync from Audiobookshelf
 * Fetches all audiobooks and caches metadata + cover images locally */
router.post("/sync", async (_req, res) => {
    try {
        const settings = await getSystemSettings();

        if (!settings?.audiobookshelfEnabled) {
            return res
                .status(400)
                .json({ error: NOT_ENABLED });
        }

        logger.debug("[Audiobooks] Starting manual audiobook sync...");
        // Request-started work: the shutdown waits for the book under way, and the sync stops after it.
        const result = await runAsRequestWork((stop) => audiobookCacheService.syncAll(stop));

        res.json({
            success: true,
            result,
        });
    } catch (error: unknown) {
        const errMsg =
            error && typeof error === "object" && "message" in error
                ? String((error as { message: unknown }).message)
                : String(error);
        logger.error("[AUDIOBOOK] Sync failed:", errMsg);

        // Precondition failures the service throws on purpose (not configured,
        // disabled in settings) carry their own status -- they are caller
        // problems, not server bugs, and must not land in the 500 bucket.
        if (error instanceof UserFacingError) {
            return res.status(error.statusCode).json({
                success: false,
                error: errMsg,
            });
        }
        // Distinguish upstream failures (bad credentials, network) from internal bugs.
        // An axios error from Audiobookshelf carries the remote status in error.response.status.
        const upstreamStatus =
            error && typeof error === "object" && "response" in error
                ? (error as { response?: { status?: number } }).response?.status
                : undefined;
        if (upstreamStatus === 401 || upstreamStatus === 403) {
            return res.status(400).json({
                success: false,
                error: "Audiobookshelf rejected the stored credentials — check the API key or token expiry",
            });
        }
        if (upstreamStatus != null) {
            return res.status(502).json({
                success: false,
                error: `Audiobookshelf returned status ${upstreamStatus}`,
            });
        }
        // Internal details (file paths, SQL) stay in the server log.
        res.status(500).json({
            success: false,
            error: "Audiobook sync failed",
        });
    }
});

/**
 * GET /audiobooks/search
 * Search audiobooks
 */
router.get("/search", async (req, res) => {
    try {
        if (!(await listReadable(res))) return;

        const query = searchQuery.safeParse(req.query);
        if (!query.success) return invalidRequest(req, res, query.error);
        const { q } = query.data;

        const results = await audiobookshelfService.searchAudiobooks(q);
        res.json(results);
    } catch (error) {
        safeError(res, "Failed to search audiobooks", error);
    }
});

/**
 * GET /audiobooks
 * Get all audiobooks from cached database (instant, no API calls)
 */
router.get("/", async (req, res) => {
    logger.debug("[Audiobooks] GET / - fetching audiobooks list");
    try {
        const settings = await getSystemSettings();

        if (!settings?.audiobookshelfEnabled) {
            return res.status(200).json({
                configured: false,
                enabled: false,
                audiobooks: [],
            });
        }

        // Read from cached database instead of hitting Audiobookshelf API.
        // sortName, not title -- kept in sync at write time in both
        // audiobookCache.ts and audiobookshelf.ts -- so "The Hobbit" files
        // under H, not T.
        const audiobooks = await prisma.audiobook.findMany({
            orderBy: { sortName: "asc" },
        });

        const audiobookIds = audiobooks.map((book) => book.id);
        const progressEntries =
            audiobookIds.length > 0
                ? await prisma.audiobookProgress.findMany({
                      where: {
                          userId: req.user!.id,
                          audiobookshelfId: { in: audiobookIds },
                      },
                  })
                : [];
        const progressMap = new Map(
            progressEntries.map((entry) => [entry.audiobookshelfId, entry])
        );

        // Get user's progress for each audiobook. sortName is list-only: the
        // client re-sorts some views and cannot derive it — the article rules
        // live in Postgres and in artistSortName.
        const audiobooksWithProgress = audiobooks.map((book) => ({
            ...toAudiobookDto(book, progressMap.get(book.id) ?? null),
            sortName: book.sortName,
        }));

        res.json(audiobooksWithProgress);
    } catch (error) {
        safeError(res, "Failed to fetch audiobooks", error);
    }
});

/**
 * GET /audiobooks/series/:seriesName
 * Get all books in a series (from cached database)
 */
router.get(
    "/series/:seriesName",
    async (req, res) => {
        try {
            if (!(await listReadable(res))) return;

            const { seriesName } = req.params;

            // Read from cached database
            const audiobooks = await prisma.audiobook.findMany({
                where: {
                    series: seriesName,
                },
                orderBy: {
                    seriesSequence: "asc",
                },
            });

            const seriesIds = audiobooks.map((book) => book.id);
            const seriesProgressEntries =
                seriesIds.length > 0
                    ? await prisma.audiobookProgress.findMany({
                          where: {
                              userId: req.user!.id,
                              audiobookshelfId: { in: seriesIds },
                          },
                      })
                    : [];
            const seriesProgressMap = new Map(
                seriesProgressEntries.map((entry) => [
                    entry.audiobookshelfId,
                    entry,
                ])
            );

            const seriesBooks = audiobooks.map((book) =>
                toAudiobookDto(book, seriesProgressMap.get(book.id) ?? null)
            );

            res.json(seriesBooks);
        } catch (error) {
            safeError(res, "Failed to fetch series", error);
        }
    }
);

/**
 * OPTIONS /audiobooks/:id/cover
 * Handle CORS preflight request for cover images. The address may end in the cover's version.
 */
router.options("/:id/cover/:version([A-Za-z0-9_-]+)?", (req, res) => {
    const origin = resolveCorsOrigin(req.headers.origin, "http://localhost:3030");
    if (origin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "86400"); // 24 hours
    res.status(204).end();
});

/** Answers with the cover Audiobookshelf holds, read capped and only as an image, or with the route's 404. It reads
 * through `readPicture` itself rather than `fetchPicture`: the host is the admin's own Audiobookshelf, called with its
 * API key and not through the address guard (which refuses a LAN host). */
async function proxyAudiobookshelfCover(req: Request, res: Response, id: string, coverUrl: string | null | undefined): Promise<void> {
    const notFound = () => void res.status(404).json({ error: "Cover not found" });
    const settings = coverUrl ? await getSystemSettings() : null;
    if (!coverUrl || !settings?.audiobookshelfUrl || !settings?.audiobookshelfApiKey) return notFound();

    const baseUrl = settings.audiobookshelfUrl.replace(/\/$/, "");
    try {
        const response = await fetch(`${baseUrl}/api/${coverUrl}`, {
            headers: { Authorization: `Bearer ${settings.audiobookshelfApiKey}` },
            // The route is public: a stalled Audiobookshelf must not hold the request, or its socket, open.
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return notFound();
        }
        const picture = await readPicture(response);
        if (!picture) {
            logger.warn(`[Audiobook Cover] Audiobookshelf's cover for ${id} is no image or is over the size cap`);
            return notFound();
        }
        const origin = resolveCorsOrigin(req.headers.origin, "http://localhost:3030");
        res.setHeader("Content-Type", picture.contentType);
        // Kept only briefly: Audiobookshelf may hand back a picture other than the one the address names.
        res.setHeader("Cache-Control", "public, max-age=300");
        if (origin) {
            res.setHeader("Access-Control-Allow-Origin", origin);
            res.setHeader("Access-Control-Allow-Credentials", "true");
        }
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.send(picture.bytes);
    } catch (proxyError: any) {
        logger.error(`[Audiobook Cover] Proxy error for ${id}:`, proxyError.message);
        notFound();
    }
}

/**
 * GET /audiobooks/:id/cover[/:version]: the cached cover from disk, else proxied from Audiobookshelf. The version
 * only makes the address new when the cover changes. It has no runaway limit: static files with aggressive caching.
 */
router.get("/:id/cover/:version([A-Za-z0-9_-]+)?", async (req, res) => {
    try {
        const { id, version } = req.params;
        // This route is unauthenticated and `id` names a file below, so it must be a plain id.
        if (!/^[A-Za-z0-9_-]+$/.test(id)) {
            return res.status(404).json({ error: "Cover not found" });
        }

        const audiobook = await prisma.audiobook.findUnique({
            where: { id },
            select: { localCoverPath: true, coverUrl: true, coverVersion: true },
        });

        let coverPath = audiobook?.localCoverPath;

        // Fallback: check if cover exists on disk even if DB path is empty
        if (!coverPath) {
            const fallbackPath = resolveWithinMusicRoot(
                "cover-cache",
                "audiobooks",
                `${id}.jpg`
            );
            if (fallbackPath && fs.existsSync(fallbackPath)) {
                coverPath = fallbackPath;
                // Update database with the correct path, and the version the addresses sent from now on carry
                const coverVersion = await versionOfFile(fallbackPath);
                // The id is the caller's and may name no book: `updateMany` writes nothing then.
                await prisma.audiobook.updateMany({
                    where: { id },
                    data: { localCoverPath: fallbackPath, coverVersion },
                });
            }
        }

        // The stored localCoverPath is resolved too: it is a database value and could
        // point outside the music root.
        const resolvedCover = coverPath
            ? resolveWithinMusicRoot(coverPath)
            : null;
        if (resolvedCover) {
            const origin = resolveCorsOrigin(req.headers.origin, "http://localhost:3030");
            // Headers go through the send, so a file that is gone is answered by the fallback without them.
            const headers: Record<string, string> = {
                // Kept for good only for the picture the version names: a version the book has moved on from is not
                // that picture any more.
                "Cache-Control": coverCacheControl(version && version === audiobook?.coverVersion ? version : null),
                "Cross-Origin-Resource-Policy": "cross-origin",
            };
            if (origin) {
                headers["Access-Control-Allow-Origin"] = origin;
                headers["Access-Control-Allow-Credentials"] = "true";
            }
            return sendStoredFile(res, resolvedCover, { headers }, () => {
                proxyAudiobookshelfCover(req, res, id, audiobook?.coverUrl).catch((error) => safeError(res, "Failed to serve cover", error));
            });
        }

        // Audiobookshelf's copy, if it holds one; otherwise there is no cover.
        return await proxyAudiobookshelfCover(req, res, id, audiobook?.coverUrl);
    } catch (error) {
        safeError(res, "Failed to serve cover", error);
    }
});

/**
 * GET /audiobooks/:id
 * Get a specific audiobook with full details (cache-only; syncs when missing/stale/no sections).
 */
router.get("/:id", async (req, res) => {
    try {
        const settings = await getSystemSettings();

        if (!settings?.audiobookshelfEnabled) {
            return res.status(200).json({ configured: false, enabled: false });
        }

        const { id } = req.params;

        const audiobook = await audiobookCacheService.getAudiobook(id);

        if (!audiobook) {
            return res.status(404).json({ error: "Audiobook not found" });
        }

        const progress = await prisma.audiobookProgress.findUnique({
            where: {
                userId_audiobookshelfId: {
                    userId: req.user!.id,
                    audiobookshelfId: id,
                },
            },
        });

        const tracks =
            (audiobook.tracksJson as
                | { index: number; startOffset: number; duration: number }[]
                | null) ?? [];
        const sections =
            (audiobook.sectionsJson as
                | { index: number; title: string; start: number }[]
                | null) ?? [];

        res.json({
            id: audiobook.id,
            title: audiobook.title,
            author: audiobook.author || "Unknown Author",
            narrator: audiobook.narrator,
            description: audiobook.description,
            coverUrl: audiobookCoverAddress(audiobook),
            duration: audiobook.duration || 0,
            tracks,
            sections,
            libraryId: audiobook.libraryId,
            ...(audiobook.numTracks != null && { trackCount: audiobook.numTracks }),
            progress: progress ? progressDto(progress) : null,
        });
    } catch (error) {
        safeError(res, "Failed to fetch audiobook", error);
    }
});

/**
 * GET /audiobooks/:id/stream
 * Proxy the audiobook stream with authentication
 */
router.get("/:id/stream", async (req, res) => {
    try {
        logger.debug(
            `[Audiobook Stream] Request for audiobook: ${req.params.id}`
        );
        logger.debug(`[Audiobook Stream] User: ${req.user?.id || "unknown"}`);

        const settings = await getSystemSettings();

        if (!settings?.audiobookshelfEnabled) {
            logger.debug("[Audiobook Stream] Audiobookshelf not enabled");
            return res
                .status(503)
                .json({ error: "Audiobookshelf is not configured" });
        }

        const { id } = req.params;
        const query = streamQuery.safeParse(req.query);
        if (!query.success) return invalidRequest(req, res, query.error);
        const { trackIndex } = query.data;
        const rangeHeader = req.headers.range as string | undefined;

        logger.debug(
            `[Audiobook Stream] Fetching stream for ${id}, track: ${trackIndex ?? "first"}, range: ${
                rangeHeader || "none"
            }`
        );

        const { stream, headers, status } =
            await audiobookshelfService.streamAudiobook(id, rangeHeader, trackIndex);

        logger.debug(
            `[Audiobook Stream] Got stream, status: ${status}, content-type: ${headers["content-type"]}`
        );

        // Upstream 416 (a seek past the end, e.g. a wrong stored size): send a clean
        // 416 with Content-Range so the client can correct, never the error body as audio.
        if (status === 416) {
            stream.destroy();
            res.status(416);
            res.setHeader("Accept-Ranges", "bytes");
            if (headers["content-range"]) {
                res.setHeader("Content-Range", headers["content-range"]);
            }
            res.end();
            return;
        }

        const responseStatus = status || (rangeHeader ? 206 : 200);
        res.status(responseStatus);

        const contentType = upstreamHeader(headers["content-type"]) || "audio/mpeg";
        res.setHeader("Content-Type", contentType);

        const upstreamContentLength = upstreamHeader(headers["content-length"]);
        const upstreamAcceptRanges = upstreamHeader(headers["accept-ranges"]);
        if (upstreamContentLength) {
            res.setHeader("Content-Length", upstreamContentLength);
        }
        if (upstreamAcceptRanges) {
            res.setHeader("Accept-Ranges", upstreamAcceptRanges);
        } else {
            res.setHeader("Accept-Ranges", "bytes");
        }
        if (headers["content-range"]) {
            res.setHeader("Content-Range", headers["content-range"]);
        }

        res.setHeader("Cache-Control", "public, max-age=0");

        // Clean up upstream stream when client disconnects (e.g., skips track, closes browser)
        res.on("close", () => {
            if (!stream.destroyed) {
                stream.destroy();
            }
        });

        stream.pipe(res);

        stream.on("error", (error: unknown) => {
            logger.error("[Audiobook Stream] Stream error:", error);
            if (!res.headersSent) {
                safeError(res, "Audiobook stream error", error);
            } else {
                res.end();
            }
        });
    } catch (error) {
        const errMsg =
            error && typeof error === "object" && "message" in error
                ? String((error as { message: unknown }).message)
                : String(error);
        // Distinguish upstream failures (track/file gone from ABS) from internal bugs.
        // An axios error from Audiobookshelf carries the remote status in error.response.status.
        const upstreamStatus =
            error && typeof error === "object" && "response" in error
                ? (error as { response?: { status?: number } }).response?.status
                : undefined;
        if (upstreamStatus === 404) {
            return res.status(404).json({ success: false, error: `Audiobookshelf returned 404: ${errMsg}` });
        }
        if (upstreamStatus != null) {
            return res.status(502).json({ success: false, error: `Audiobookshelf returned status ${upstreamStatus}: ${errMsg}` });
        }
        safeError(res, "Failed to stream audiobook", error);
    }
});

/**
 * POST /audiobooks/:id/progress
 * Update playback progress for an audiobook
 */
router.post(
    "/:id/progress",
    async (req, res) => {
        try {
            if (!(await progressWritable(res))) return;

            const { id } = req.params;
            const body = progressBody.safeParse(req.body);
            if (!body.success) return invalidRequest(req, res, body.error, progressAnswer(body.error));
            const { currentTime: rawCurrentTime, duration: durationValue, isFinished } = body.data;

            logger.debug(
                `[Audiobook Progress] update from ${req.user!.username} for ${id}: ` +
                    `${rawCurrentTime}s of ${durationValue}s${isFinished ? ", finished" : ""}`
            );

            // Pull cached metadata to avoid hitting Audiobookshelf for every update
            const [cachedAudiobook, existingProgress] = await Promise.all([
                prisma.audiobook.findUnique({
                    where: { id },
                    select: {
                        title: true,
                        author: true,
                        coverUrl: true,
                        duration: true,
                        libraryId: true,
                        localCoverPath: true,
                    },
                }),
                prisma.audiobookProgress.findUnique({
                    where: {
                        userId_audiobookshelfId: {
                            userId: req.user!.id,
                            audiobookshelfId: id,
                        },
                    },
                }),
            ]);

            // The library's length (from Audiobookshelf) wins. Without one the player's stands in, and an earlier
            // save's copy only when the player names none: a copy is never held against a later, real length.
            const fallbackDuration =
                cachedAudiobook?.duration ||
                durationValue ||
                existingProgress?.duration ||
                0;

            // Players report no time past the end: a time beyond the book's length is its length.
            const currentTime = fallbackDuration > 0 ? Math.min(rawCurrentTime, fallbackDuration) : rawCurrentTime;

            const metadataTitle =
                cachedAudiobook?.title ||
                existingProgress?.title ||
                "Unknown Title";
            const metadataAuthor =
                cachedAudiobook?.author ||
                existingProgress?.author ||
                "Unknown Author";
            const metadataCover =
                cachedAudiobook?.coverUrl || existingProgress?.coverUrl || null;

            const progress = await prisma.audiobookProgress.upsert({
                where: {
                    userId_audiobookshelfId: {
                        userId: req.user!.id,
                        audiobookshelfId: id,
                    },
                },
                create: {
                    userId: req.user!.id,
                    audiobookshelfId: id,
                    title: metadataTitle,
                    author: metadataAuthor,
                    coverUrl: metadataCover,
                    currentTime,
                    duration: fallbackDuration,
                    isFinished,
                    lastPlayedAt: new Date(),
                },
                update: {
                    title: metadataTitle,
                    author: metadataAuthor,
                    coverUrl: metadataCover,
                    currentTime,
                    duration: fallbackDuration,
                    isFinished,
                    lastPlayedAt: new Date(),
                },
            });

            // Also update progress in Audiobookshelf
            try {
                await audiobookshelfService.updateProgress(
                    id,
                    currentTime,
                    fallbackDuration,
                    isFinished
                );
                logger.debug(`[Audiobook Progress] synced to Audiobookshelf`);
            } catch (error) {
                logger.error(
                    "Failed to sync progress to Audiobookshelf:",
                    error
                );
                // Continue anyway - local progress is saved
            }

            res.json({
                success: true,
                progress: {
                    currentTime: progress.currentTime,
                    progress:
                        progress.duration > 0
                            ? (progress.currentTime / progress.duration) * 100
                            : 0,
                    isFinished: progress.isFinished,
                },
            });
        } catch (error) {
            safeError(res, "Failed to update progress", error);
        }
    }
);

/**
 * DELETE /audiobooks/:id/progress
 * Remove/reset progress for an audiobook
 */
router.delete(
    "/:id/progress",
    async (req, res) => {
        try {
            if (!(await progressWritable(res))) return;

            const { id } = req.params;

            logger.debug(
                `[Audiobook Progress] removing progress for ${id} (${req.user!.username})`
            );

            await prisma.audiobookProgress.deleteMany({
                where: {
                    userId: req.user!.id,
                    audiobookshelfId: id,
                },
            });

            logger.debug(`   Progress removed from database`);

            // Also remove progress from Audiobookshelf
            try {
                await audiobookshelfService.updateProgress(id, 0, 0, false);
                logger.debug(`   Progress reset in Audiobookshelf`);
            } catch (error) {
                logger.error(
                    "Failed to reset progress in Audiobookshelf:",
                    error
                );
                // Continue anyway - local progress is deleted
            }

            res.json({
                success: true,
                message: "Progress removed",
            });
        } catch (error) {
            safeError(res, "Failed to remove progress", error);
        }
    }
);

export default router;
