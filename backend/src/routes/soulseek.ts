/** Soulseek routes: UI searches and track downloads over the vendored soulseek-ts connection. */

import { logger } from "../utils/logger";
import { z } from "zod";
import { invalidRequest, refuseRequest, safeError } from "../utils/errors";
import { Router } from "express";
import { requireAcquirePermission } from "../middleware/auth";
import { soulseekService } from "../services/soulseek";
import { randomUUID } from "crypto";
import { eventBus } from "../services/eventBus";
import { MANUAL_LINE_FULL, requestManualDownload } from "../services/downloads/manualSoulseek";
import type { FileSearchResponse } from "../lib/soulseek/messages/from/peer";
import { FileAttribute } from "../lib/soulseek/messages/common";

const router = Router();

interface SearchSession {
    query: string;
    results: FormattedSearchResult[];
    createdAt: Date;
    userId: string;
}

const searchSessions = new Map<string, SearchSession>();
const SEARCH_SESSION_TTL = 5 * 60 * 1000; // 5 minutes
const MAX_SEARCH_SESSIONS = 50;

/** The last part of a peer's path, which may use either slash; empty when the path ends in one. */
const leafName = (peerPath: string) => peerPath.split(/[/\\]/).pop() ?? "";

const optionalText = z.string().nullish();

const searchBody = z.object({ query: optionalText, artist: optionalText, title: optionalText });

const downloadBody = z.object({
    username: z.string().min(1),
    filepath: z.string().min(1),
    artist: optionalText,
    title: optionalText,
    album: optionalText,
    filename: optionalText,
    // The size of the search result picked, in bytes; a client that sends none gets 0.
    size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullish(),
});

/** The download form's answer for what it was sent: the first field it names, in the order the form checks them. */
function downloadRefusal(error: z.ZodError): string {
    const fields = new Set(error.issues.map((issue) => String(issue.path[0] ?? "username")));
    if (fields.has("username") || fields.has("filepath")) return "username and filepath are required";
    if (fields.has("size") && fields.size === 1) return "size must be a whole number of bytes";
    return "artist, title, album and filename must be text";
}

/** A song title from a file name: no extension, no leading track number. */
const titleFromFileName = (fileName: string) =>
    fileName.replace(/\.[^.]+$/, "").replace(/^\d+[\s.\-_]*/, "").replace(/^\s*-\s*/, "").trim();

function formatSearchResult(response: FileSearchResponse) {
    return response.files.map((file) => {
        const fullPath = file.filename;
        const filename = leafName(fullPath) || fullPath;
        const format = filename.toLowerCase().endsWith(".flac") ? "flac" : "mp3";
        const pathParts = fullPath.split(/[/\\]/);
        const parsedArtist = pathParts.length > 2 ? pathParts[pathParts.length - 3] : undefined;
        const parsedAlbum = pathParts.length > 1 ? pathParts[pathParts.length - 2] : undefined;
        const parsedTitle = titleFromFileName(filename) || undefined;

        return {
            username: response.username,
            path: fullPath,
            filename,
            size: Number(file.size),
            bitrate: file.attrs.get(FileAttribute.Bitrate) || 0,
            format,
            parsedArtist,
            parsedAlbum,
            parsedTitle,
        };
    });
}

type FormattedSearchResult = ReturnType<typeof formatSearchResult>[number];

setInterval(() => {
    const now = Date.now();
    for (const [searchId, session] of searchSessions.entries()) {
        if (now - session.createdAt.getTime() > SEARCH_SESSION_TTL) {
            searchSessions.delete(searchId);
        }
    }
}, 60_000).unref();

async function requireSoulseekConfigured(_req: any, res: any, next: any) {
    try {
        const available = await soulseekService.isAvailable();

        if (!available) {
            return res.status(403).json({
                error: "Soulseek credentials not configured. Add username/password in System Settings.",
            });
        }

        next();
    } catch (error) {
        logger.error("Error checking Soulseek settings:", error);
        res.status(500).json({ error: "Failed to check settings" });
    }
}

/**
 * GET /soulseek/status
 * Check connection status
 */
router.get("/status", async (_req, res) => {
    try {
        const available = await soulseekService.isAvailable();

        if (!available) {
            return res.json({
                enabled: false,
                connected: false,
                message: "Soulseek credentials not configured",
            });
        }

        const status = await soulseekService.getStatus();

        res.json({
            enabled: true,
            connected: status.connected,
            username: status.username,
        });
    } catch (error) {
        safeError(res, "Soulseek status", error);
    }
});

/**
 * POST /soulseek/connect
 * Connects the server's one Soulseek connection, shared by every listener, so admins only.
 */
router.post(
    "/connect",
    requireSoulseekConfigured,
    async (_req, res) => {
        try {
            await soulseekService.connect();

            res.json({
                success: true,
                message: "Connected to Soulseek network",
            });
        } catch (error) {
            safeError(res, "Soulseek connect", error);
        }
    },
);

/** POST /soulseek/search
 * General search - supports both freeform queries and track-specific searches
 * Returns a searchId for polling results (async pattern) */
router.post(
    "/search",
    requireSoulseekConfigured,
    async (req, res) => {
        try {
            const parsed = searchBody.safeParse(req.body);
            if (!parsed.success) return invalidRequest(req, res, parsed.error);
            const { query, artist, title } = parsed.data;

            // Either a free-text query or an artist and title
            let searchQuery: string;

            if (query) {
                searchQuery = query;
            } else if (artist && title) {
                searchQuery = `${artist} ${title}`;
            } else {
                return refuseRequest(req, res, "query, or both artist and title, required", "Either 'query' or both 'artist' and 'title' are required");
            }

            logger.debug(
                `[Soulseek] Starting general search: "${searchQuery}"`,
            );

            if (searchSessions.size >= MAX_SEARCH_SESSIONS) {
                let oldestId: string | null = null;
                let oldestTime = Infinity;
                for (const [id, session] of searchSessions.entries()) {
                    if (session.createdAt.getTime() < oldestTime) {
                        oldestTime = session.createdAt.getTime();
                        oldestId = id;
                    }
                }
                if (oldestId) searchSessions.delete(oldestId);
            }

            const userId = req.user!.id;

            const searchId = randomUUID();
            searchSessions.set(searchId, {
                query: searchQuery,
                results: [],
                createdAt: new Date(),
                userId,
            });

            let streamedCount = 0;
            const MAX_STREAMED_RESULTS = 200;
            let searchAborted = false;

            // 10 s is enough for 200+ results and keeps the UI quick
            soulseekService
                .searchTrack(searchQuery, "", undefined, false, 10000, (response) => {
                    if (searchAborted || streamedCount >= MAX_STREAMED_RESULTS) {
                        searchAborted = true;
                        return;
                    }

                    const formatted = formatSearchResult(response);

                    // Filter for decent quality results (FLAC or 128kbps+ MP3, allow unknown bitrate)
                    const highQuality = formatted.filter(r =>
                        r.format === "flac" || r.bitrate === 0 || r.bitrate >= 128
                    );

                    if (highQuality.length > 0) {
                        const toSend = highQuality.slice(0, MAX_STREAMED_RESULTS - streamedCount);
                        streamedCount += toSend.length;

                        eventBus.emit({
                            type: "search:result",
                            userId,
                            payload: { searchId, results: toSend },
                        });
                    }

                    // Also accumulate in session for GET fallback (all results, not filtered)
                    const session = searchSessions.get(searchId);
                    if (session) {
                        session.results.push(...formatted);
                    }
                })
                .then((result) => {
                    try {
                        eventBus.emit({
                            type: "search:complete",
                            userId,
                            payload: { searchId, found: result.found, matchCount: result.allMatches.length },
                        });
                        logger.debug(
                            `[Soulseek] Search ${searchId} completed: ${result.allMatches.length} matches`,
                        );
                    } catch (emitErr: any) {
                        logger.error(`[Soulseek] Search ${searchId} post-completion error: ${emitErr.message}`);
                    }
                })
                .catch((err) => {
                    try {
                        eventBus.emit({
                            type: "search:complete",
                            userId,
                            payload: { searchId, found: false, matchCount: 0, error: err.message },
                        });
                        logger.error(
                            `[Soulseek] Search ${searchId} failed:`,
                            err.message,
                        );
                    } catch (emitErr: any) {
                        logger.error(`[Soulseek] Search ${searchId} failed (${err.message}) and emit also failed: ${emitErr.message}`);
                    }
                });

            res.json({
                searchId,
                message: "Search started",
            });
        } catch (error) {
            safeError(res, "Soulseek search", error);
        }
    },
);

/**
 * GET /soulseek/search/:searchId
 * Get results for an ongoing search
 */
router.get("/search/:searchId", async (req, res) => {
    try {
        const { searchId } = req.params;
        const session = searchSessions.get(searchId);
        const userId = req.user!.id;

        if (!session || session.userId !== userId) {
            return res.status(404).json({
                error: "Search not found or expired",
                results: [],
                count: 0,
            });
        }

        res.json({
            results: session.results,
            count: session.results.length,
        });
    } catch (error) {
        safeError(res, "Get search results", error);
    }
});

/**
 * POST /soulseek/download
 * Download a specific file from a specific user. Answers its job; with no job, `alreadyInLibrary` when a playable
 * library song has its place, or `alreadyQueued` when another person's download is fetching it.
 */
router.post(
    "/download",
    requireAcquirePermission,
    requireSoulseekConfigured,
    async (req, res) => {
        try {
            const parsed = downloadBody.safeParse(req.body);
            if (!parsed.success) return invalidRequest(req, res, parsed.error, downloadRefusal(parsed.error));
            const { username, filepath, artist, title, album, filename, size } = parsed.data;

            const fileName = filename || leafName(filepath) || "track.mp3";

            // Without an artist or title, the file name stands in.
            let resolvedArtist = artist;
            let resolvedTitle = title;

            if (!resolvedArtist || !resolvedTitle) {
                const name = titleFromFileName(filename || leafName(filepath));

                if (!resolvedTitle) resolvedTitle = name || "Unknown";
                if (!resolvedArtist) resolvedArtist = "Unknown";
                logger.warn(`[Soulseek] Derived artist/title from filename: "${resolvedArtist}" - "${resolvedTitle}"`);
            }

            logger.debug(`[Soulseek] Downloading from ${username}: ${filepath}`);

            const match = {
                username,
                fullPath: filepath,
                filename: fileName,
                size: size ?? 0,
                quality: "unknown",
                score: 0,
            };

            // The job shows the download in Activity; its end reaches the person through the tray.
            const outcome = await requestManualDownload({
                userId: req.user!.id,
                subject: `${resolvedArtist} - ${resolvedTitle}`,
                peerFile: match,
                artist: resolvedArtist,
                album: album || "Unknown Album",
            });
            if (outcome.kind === "alreadyRunning") {
                return res.json({ success: true, jobId: outcome.jobId, message: "Already downloading" });
            }
            if (outcome.kind === "full") {
                return res.status(429).json({ error: MANUAL_LINE_FULL });
            }
            if (outcome.kind === "inLibrary") {
                return res.json({ success: true, alreadyInLibrary: true, message: "Already in the library" });
            }
            if (outcome.kind === "queuedByOther") {
                return res.json({ success: true, alreadyQueued: true, message: "Already queued by another user" });
            }
            res.json({ success: true, jobId: outcome.jobId, message: "Download started" });
        } catch (error) {
            safeError(res, "Soulseek download", error);
        }
    },
);

/**
 * POST /soulseek/disconnect
 * Drops the server's one Soulseek connection, for every listener, so admins only.
 */
router.post("/disconnect", async (_req, res) => {
    try {
        soulseekService.disconnect();
        res.json({ success: true, message: "Disconnected" });
    } catch (error) {
        safeError(res, "Soulseek disconnect", error);
    }
});

export default router;
