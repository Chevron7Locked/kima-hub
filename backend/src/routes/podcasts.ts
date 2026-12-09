import { Router, Request, Response } from "express";
import { logger } from "../utils/logger";
import { withTimeout } from "../utils/timeout";
import { forgetSearchesOf } from "../services/search";
import { upstreamFailure, upstreamUnreachable } from "../utils/upstream";
import { prisma, Prisma } from "../utils/db";
import { FeedReadError, rssParserService } from "../services/rss-parser";
import { distinctEpisodes, episodeRow, refreshPodcastFeed } from "../services/podcastRefresh";
import { parseRangeHeader } from "../utils/rangeParser";
import { invalidRequest, safeError } from "../utils/errors";
import { guardedAxios, validateUrlForFetch } from "../utils/ssrf";
import axios from "axios";
import { z } from "zod";
import fs from "fs";
import type { OutgoingHttpHeaders } from "http";
import type { Readable } from "stream";
import { resolveCorsOrigin } from "./audiobooks";
import { upstreamHeader } from "../utils/upstreamHeaders";
import { PODCAST_AUDIO_USER_AGENT } from "../config";
import {
    assignCategories,
    categoryTree,
    chart,
    CHART_MAX,
    forYou,
    lookupShows,
    isCategory,
    oldestEpisode,
    rememberSnippet,
    similarShows,
    snippetFor,
    toDiscoveryItems,
    type Snippet,
} from "../services/podcastCatalog";
import { proxyPreviewStream } from "../utils/previewProxy";
import { wholeNumber } from "../utils/wholeNumber";
import { episodePercent } from "../utils/episodePercent";

const router = Router();

// Bound the feed fetch for a show not yet followed, so a slow or dead feed does not sit on the 30s parser
// timeout. The preview then answers from Apple's data alone; the sample has nothing else to play, so a slow
// feed there is a 502.
const PREVIEW_RSS_TIMEOUT_MS = 8000;

/** How far a listener is through an episode, as every route reports it (`episodePercent`). */
const progressOf = (
    p: { currentTime: number; duration: number; isFinished: boolean; lastPlayedAt: Date } | null | undefined,
    episodeDuration: number,
) =>
    p
        ? {
              currentTime: p.currentTime,
              progress: episodePercent(p.currentTime, p.duration, episodeDuration),
              isFinished: p.isFinished,
              lastPlayedAt: p.lastPlayedAt,
          }
        : null;

/** An episode as the show list and the new-episodes list show it. */
const episodeListing = (
    ep: { id: string; title: string; description: string | null; duration: number; publishedAt: Date; imageUrl: string | null },
    progress: Parameters<typeof progressOf>[0],
) => ({
    id: ep.id,
    title: ep.title,
    description: ep.description,
    duration: ep.duration,
    publishedAt: ep.publishedAt,
    coverUrl: ep.imageUrl,
    progress: progressOf(progress, ep.duration),
});

function corsHeaders(corsOrigin: string | null) {
    return corsOrigin
        ? {
              "Access-Control-Allow-Origin": corsOrigin,
              "Access-Control-Allow-Credentials": "true",
          }
        : {};
}

function pipeCachedFile(
    res: Response,
    filePath: string,
    status: 200 | 206,
    headers: OutgoingHttpHeaders,
    range?: { start: number; end: number },
) {
    res.writeHead(status, headers);
    const fileStream = fs.createReadStream(filePath, range);
    res.on("close", () => {
        if (!fileStream.destroyed) fileStream.destroy();
    });
    fileStream.pipe(res);
    fileStream.on("error", (err) => {
        logger.error("    Cache stream error:", err);
        if (!res.headersSent) {
            res.status(500).json({ error: "Failed to stream episode" });
        } else {
            res.end();
        }
    });
}

function pipeUpstream(res: Response, upstream: Readable, label: string) {
    upstream.on("error", (err: Error) => {
        // A client that seeks away closes the stream early; that is not an error.
        if ((err as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
            logger.debug(`    ${label} error: ${err.message}`);
        }
        if (!res.writableEnded) {
            res.end();
        }
    });
    res.on("close", () => {
        if (!upstream.destroyed) upstream.destroy();
    });
    upstream.pipe(res);
}

/**
 * GET /podcasts
 * Get all podcasts the user is subscribed to
 */
router.get("/", async (req, res) => {
    try {
        const subscriptions = await prisma.podcastSubscription.findMany({
            where: { userId: req.user!.id },
            include: {
                podcast: {
                    include: {
                        episodes: {
                            orderBy: { publishedAt: "desc" },
                            take: 5, // Get latest 5 episodes per podcast
                            include: {
                                progress: {
                                    where: { userId: req.user!.id },
                                },
                            },
                        },
                    },
                },
            },
            orderBy: { subscribedAt: "desc" },
        });

        const podcasts = subscriptions.map((sub) => {
            const podcast = sub.podcast;
            return {
                id: podcast.id,
                title: podcast.title,
                author: podcast.author,
                description: podcast.description,
                coverUrl: podcast.imageUrl,
                episodeCount: podcast.episodeCount,
                // Kima has no episode auto-download; the iOS app still requires the field.
                autoDownloadEpisodes: false,
                // The episodes come newest first: the first one's date is when the show last published.
                latestEpisodeAt: podcast.episodes[0]?.publishedAt ?? null,
                episodes: podcast.episodes.map((ep) => episodeListing(ep, ep.progress[0])),
            };
        });

        res.json(podcasts);
    } catch (error) {
        safeError(res, "Error fetching podcasts", error);
    }
});

const pageParams = z.object({
    limit: z.coerce.number().int().min(1).max(CHART_MAX).default(20),
    offset: z.coerce.number().int().min(0).max(CHART_MAX).default(0),
    // "true": nobody is waiting on this chart yet (the podcasts page's category rows), so it queues for Apple
    // behind requests a person is waiting on.
    background: z.enum(["true", "false"]).optional(),
});

/**
 * An upstream's trouble (Apple, a show's feed or audio host) is never Kima's 500: it has no such thing → 404 with
 * `missing`; it is down, throttling or answered with something else → 502 with `down` (utils/upstream).
 */
function answerUpstreamFailure(res: Response, label: string, error: unknown, missing: string, down: string) {
    const failure = upstreamFailure(error);
    if (failure === "missing") return res.status(404).json({ error: missing });
    if (failure === "down") {
        logger.warn(`[PODCAST] ${label}: ${(error as Error).message}`);
        return res.status(502).json({ error: down });
    }
    return safeError(res, label, error);
}

const appleFailure = (res: Response, label: string, error: unknown) =>
    answerUpstreamFailure(res, label, error, "Apple Podcasts has no such chart or show", "Apple Podcasts did not answer; try again shortly");

/** GET /podcasts/categories — Apple's podcast categories, sub-categories naming their parent. */
router.get("/categories", async (_req, res) => {
    try {
        res.json(await categoryTree());
    } catch (error) {
        appleFailure(res, "Error fetching podcast categories", error);
    }
});

/** A category id: a whole number. */
const categoryId = z.number().int();

// A blank or half-numeric category (`wholeNumber` answers NaN) is malformed, not category 0 or 16.
const chartsQuery = pageParams.extend({ category: z.string().optional() });

const GENRE_IDS = "comma-separated genre ids required";
const genresQuery = z.object({
    genres: z
        .string(GENRE_IDS)
        .transform((genres) => genres.split(",").map((g) => wholeNumber(g)))
        .refine((ids) => !ids.some((id) => Number.isNaN(id)), GENRE_IDS),
});

/**
 * A page of Apple's chart for a category (null: the overall chart). An id that is not a whole number, or a page
 * out of range, is a 400; an id that is not one of Apple's categories a 404, before Apple is asked for its chart.
 */
async function answerChart(
    req: Request,
    res: Response,
    category: number | null,
    page: z.ZodSafeParseResult<z.infer<typeof pageParams>>,
    label: string,
) {
    if (!page.success) return invalidRequest(req, res, page.error);
    const id = category === null ? null : categoryId.safeParse(category);
    if (id && !id.success) return invalidRequest(req, res, id.error);
    try {
        if (category !== null && !(await isCategory(category))) {
            return res.status(404).json({ error: "No such podcast category" });
        }
        const priority = page.data.background === "true" ? "background" : "interactive";
        const shows = (await chart(category, priority)).slice(page.data.offset, page.data.offset + page.data.limit);
        res.json(await toDiscoveryItems(shows));
    } catch (error) {
        appleFailure(res, label, error);
    }
}

/** GET /podcasts/charts?category=<id>&limit&offset — Apple's chart for a category, the overall chart without one. */
router.get("/charts", (req, res) => {
    const page = chartsQuery.safeParse(req.query);
    const given = page.success ? page.data.category : undefined;
    const category = given === undefined ? null : wholeNumber(given);
    return answerChart(req, res, category, page, "Error fetching podcast chart");
});

/** GET /podcasts/for-you — rows from the categories of the shows this user follows. */
router.get("/for-you", async (req, res) => {
    try {
        res.json(await forYou(req.user!.id));
    } catch (error) {
        appleFailure(res, "Error building podcast recommendations", error);
    }
});

/** Category ids with Apple's names; a show page still answers when Apple's list cannot be read. */
async function namedCategories(ids: number[]): Promise<Array<{ id: number; name: string }>> {
    if (ids.length === 0) return [];
    try {
        const names = new Map((await categoryTree()).map((c) => [c.id, c.name]));
        return ids.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)! }));
    } catch (err) {
        logger.warn(`[PODCAST] Category names unavailable: ${(err as Error).message}`);
        return [];
    }
}

/**
 * GET /podcasts/listening — across every followed show: episodes in progress (most recently played first) and,
 * like a podcast app's "up next", each show's newest episode while it is still unplayed, newest first.
 */
router.get("/listening", async (req, res) => {
    const userId = req.user!.id;
    const followed = { podcast: { subscriptions: { some: { userId } } } };
    try {
        const newestPerShow = await prisma.$queryRaw<{ id: string }[]>`
            SELECT DISTINCT ON (e."podcastId") e.id
            FROM "PodcastEpisode" e
            JOIN "PodcastSubscription" s ON s."podcastId" = e."podcastId" AND s."userId" = ${userId}
            ORDER BY e."podcastId", e."publishedAt" DESC, e.id`;
        const [inProgress, newEpisodes] = await Promise.all([
            prisma.podcastProgress.findMany({
                where: { userId, isFinished: false, currentTime: { gt: 0 }, episode: followed },
                orderBy: { lastPlayedAt: "desc" },
                take: 12,
                include: { episode: { include: { podcast: true } } },
            }),
            prisma.podcastEpisode.findMany({
                where: { id: { in: newestPerShow.map((r) => r.id) }, progress: { none: { userId } } },
                orderBy: { publishedAt: "desc" },
                take: 20,
                include: { podcast: true },
            }),
        ]);
        const row = (
            ep: (typeof newEpisodes)[number],
            progress: { currentTime: number; duration: number; isFinished: boolean; lastPlayedAt: Date } | null,
        ) => ({
            podcast: { id: ep.podcast.id, title: ep.podcast.title, coverUrl: ep.podcast.imageUrl },
            episode: episodeListing(ep, progress),
        });
        res.json({
            inProgress: inProgress.map((p) => row(p.episode, p)),
            newEpisodes: newEpisodes.map((ep) => row(ep, null)),
        });
    } catch (error) {
        safeError(res, "Error fetching podcast listening", error);
    }
});

/** GET /podcasts/discover/top?limit&offset — the overall chart, as /charts (kept for the iOS app, which asks here). */
router.get("/discover/top", (req, res) => answerChart(req, res, null, pageParams.safeParse(req.query), "Error fetching top podcasts"));

/**
 * GET /podcasts/discover/genres?genres=a,b — the first ten of each category's chart, keyed by category id. Only
 * Apple's own categories are asked for, each once; an id that is not one is left out of the answer.
 */
router.get("/discover/genres", async (req, res) => {
    const asked = genresQuery.safeParse(req.query);
    if (!asked.success) return invalidRequest(req, res, asked.error);
    const ids = asked.data.genres;
    try {
        const known = new Set((await categoryTree()).map((c) => c.id));
        const out: Record<number, unknown> = {};
        for (const id of new Set(ids)) {
            if (known.has(id)) out[id] = await toDiscoveryItems((await chart(id)).slice(0, 10));
        }
        res.json(out);
    } catch (error) {
        appleFailure(res, "Error fetching genre podcasts", error);
    }
});

/** GET /podcasts/discover/genre/:genreId?limit&offset — one category's chart, as /charts (kept for the iOS app). */
router.get("/discover/genre/:genreId", (req, res) =>
    answerChart(
        req,
        res,
        wholeNumber(req.params.genreId),
        pageParams.safeParse(req.query),
        "Error fetching paginated genre podcasts",
    ),
);

// Apple (iTunes) ids are numbers. Anything else (Kima's own podcast id, which the podcast page falls back to) is not
// a show Apple has, so it is a 404 before any request to Apple.
router.param("itunesId", (_req, res, next, itunesId: string) => {
    if (!/^\d+$/.test(itunesId)) return res.status(404).json({ error: "Podcast not found" });
    next();
});

/**
 * GET /podcasts/preview/:itunesId
 * Preview a podcast by its Apple (iTunes) id, before following it
 */
router.get("/preview/:itunesId", async (req, res) => {
    try {
        const { itunesId } = req.params;
        const show = await previewShow(itunesId, res);
        if (!show) return;

        const existingPodcast = await prisma.podcast.findFirst({
            where: { OR: [{ itunesId }, ...(show.feedUrl ? [{ feedUrl: show.feedUrl }] : [])] },
            select: { id: true },
        });
        const subscribed = existingPodcast ? await isSubscribed(req.user!.id, existingPodcast.id) : false;

        let description = "";
        let previewEpisodes: Array<{ title: string; publishedAt: Date; duration: number; description: string }> = [];
        let snippet: Snippet | null = null;
        if (show.feedUrl) {
            try {
                const feedResult = await withTimeout(
                    rssParserService.parseFeed(show.feedUrl),
                    PREVIEW_RSS_TIMEOUT_MS,
                    "RSS preview timed out",
                );
                description = feedResult.podcast.description || "";
                previewEpisodes = [...feedResult.episodes]
                    .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
                    .slice(0, PREVIEW_EPISODES)
                    .map((ep) => ({
                        title: ep.title,
                        publishedAt: ep.publishedAt,
                        duration: ep.duration || 0,
                        description: ep.description || "",
                    }));
                snippet = snippetFrom(feedResult.episodes);
                if (snippet) await rememberSnippet(itunesId, snippet);
            } catch (error) {
                logger.warn(`  Failed to fetch RSS feed for preview:`, error);
            }
        }

        const categories = await namedCategories(show.categoryIds);
        res.json({
            itunesId: show.itunesId,
            title: show.title,
            author: show.author,
            description,
            coverUrl: show.coverUrl,
            feedUrl: show.feedUrl,
            genres: categories.map((c) => c.name),
            categories,
            episodeCount: show.episodeCount,
            previewEpisodes,
            snippet: snippet ? { ...snippet, audioUrl: undefined } : null,
            isSubscribed: subscribed,
            subscribedPodcastId: subscribed ? existingPodcast!.id : null,
        });
    } catch (error) {
        appleFailure(res, "Error previewing podcast", error);
    }
});

/** The newest episodes a preview lists, with their summaries. */
const PREVIEW_EPISODES = 20;

function snippetFrom(episodes: Array<{ title: string; publishedAt: Date; duration: number; description?: string; audioUrl: string }>): Snippet | null {
    const ep = oldestEpisode(episodes);
    return ep
        ? { title: ep.title, publishedAt: ep.publishedAt.toISOString(), duration: ep.duration || 0, description: ep.description || "", audioUrl: ep.audioUrl }
        : null;
}

/**
 * GET /podcasts/preview/:itunesId/snippet — the show's first episode, streamed through Kima with range support,
 * so a show can be heard before it is followed. Nothing is stored; the feed (from Apple's record) names the audio.
 */
router.get("/preview/:itunesId/snippet", async (req, res) => {
    const { itunesId } = req.params;
    try {
        const snippet = await snippetFor(itunesId, async (feedUrl) => {
            const feed = await withTimeout(rssParserService.parseFeed(feedUrl), PREVIEW_RSS_TIMEOUT_MS, "RSS snippet timed out");
            return snippetFrom(feed.episodes);
        });
        if (!snippet) {
            return res.status(404).json({ error: "This podcast has no episode to sample" });
        }
        const ssrfError = await validateUrlForFetch(snippet.audioUrl);
        if (ssrfError) {
            return res.status(400).json({ error: `Invalid episode audio URL: ${ssrfError}` });
        }
        await proxyPreviewStream(res, snippet.audioUrl, {
            notFoundMessage: "Episode audio not found",
            logLabel: "[PODCAST SNIPPET]",
            rangeHeader: req.headers.range,
        });
    } catch (error) {
        answerUpstreamFailure(res, "Error streaming podcast snippet", error, "This podcast has no episode to sample", "The show's feed did not answer; try again shortly");
    }
});

/**
 * GET /podcasts/preview/:itunesId/similar — a show not followed yet: shows on its categories' charts, as /:id/similar.
 */
router.get("/preview/:itunesId/similar", async (req, res) => {
    const { itunesId } = req.params;
    try {
        const show = await previewShow(itunesId, res);
        if (!show) return;
        res.json(await similarShows(show));
    } catch (error) {
        appleFailure(res, "Error fetching similar podcasts", error);
    }
});

/**
 * POST /podcasts/refresh-all
 * Queue refresh jobs for all of the user's subscribed podcasts
 */
router.post("/refresh-all", async (req, res) => {
    try {
        const userId = req.user!.id;

        const subscriptions = await prisma.podcastSubscription.findMany({
            where: { userId },
            select: { podcastId: true, podcast: { select: { id: true, title: true } } },
        });

        if (subscriptions.length === 0) {
            return res.json({ queued: 0, message: "No subscribed podcasts" });
        }

        const { podcastQueue } = await import("../workers/enrichmentQueues");
        let queued = 0;
        for (const sub of subscriptions) {
            try {
                await podcastQueue.add(
                    "refresh",
                    { podcastId: sub.podcastId, podcastTitle: sub.podcast.title },
                    { jobId: `podcast-${sub.podcastId}-${Date.now()}` },
                );
                queued++;
            } catch (err) {
                logger.warn(`[PODCAST] Could not queue a refresh of ${sub.podcastId}: ${(err as Error).message}`);
            }
        }

        res.json({
            queued,
            total: subscriptions.length,
            message: `Queued ${queued} podcast${queued !== 1 ? "s" : ""} for refresh`,
        });
    } catch (error) {
        safeError(res, "Error refreshing all podcasts", error);
    }
});

/** Episodes per page, and with a podcast's detail, so the response does not grow with the show's age. */
const EPISODE_PAGE_SIZE = 50;
const EPISODE_PAGE_MAX = 200;

/** The show an Apple id names, or null once a 404 has been sent. */
async function previewShow(itunesId: string, res: Response) {
    const show = (await lookupShows([itunesId])).get(itunesId);
    if (!show) res.status(404).json({ error: "Podcast not found" });
    return show ?? null;
}

/** A whole number above 0 read from text; anything else gives null. */
function countAbove0(raw: string | undefined): number | null {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * A page of a show's episodes. limit and offset are clamped rather than refused, as the other paged lists here are: a
 * nonsense number falls back to the default. "oldest" must decide the page on the server: re-sorting a newest-first
 * page client-side can only ever show the oldest of the newest page, never the true oldest.
 */
const episodePageQuery = z.object({
    limit: z
        .string()
        .optional()
        .transform((raw) => Math.min(countAbove0(raw) ?? EPISODE_PAGE_SIZE, EPISODE_PAGE_MAX)),
    offset: z
        .string()
        .optional()
        .transform((raw) => countAbove0(raw) ?? 0),
    order: z
        .string()
        .optional()
        .transform((order): "asc" | "desc" => (order === "oldest" ? "asc" : "desc")),
});

async function isSubscribed(userId: string, podcastId: string): Promise<boolean> {
    return (await prisma.podcastSubscription.count({ where: { userId, podcastId } })) > 0;
}

/** Answers 404 and returns true when the person does not subscribe to the show. */
async function refusedUnsubscribed(userId: string, podcastId: string, res: Response): Promise<boolean> {
    if (await isSubscribed(userId, podcastId)) return false;
    res.status(404).json({ error: "Podcast not found or not subscribed" });
    return true;
}

/** A request for a page of a show's episodes the person follows: the show id and the page asked for, or null once a
 * 400 or 404 has been sent. */
async function followedEpisodePage(req: Request, res: Response) {
    const { id } = req.params;
    const asked = episodePageQuery.safeParse(req.query);
    if (!asked.success) {
        invalidRequest(req, res, asked.error);
        return null;
    }
    const { limit, offset, order } = asked.data;
    if (await refusedUnsubscribed(req.user!.id, id, res)) return null;
    return { id, limit, offset, order };
}

/** The show's episode (its length), or null after answering 404 when it is not one of the show's. */
async function episodeOfShow(podcastId: string, episodeId: string, res: Response): Promise<{ duration: number } | null> {
    const episode = await prisma.podcastEpisode.findFirst({ where: { id: episodeId, podcastId }, select: { duration: true } });
    if (episode) return episode;
    res.status(404).json({ error: "Episode not found" });
    return null;
}

/** A page of one show's episodes with this listener's progress and downloads, and how many episodes the show has. */
async function episodePage(
    userId: string,
    podcastId: string,
    page: { limit: number; offset: number; order: "asc" | "desc" },
) {
    const [rows, total] = await Promise.all([
        prisma.podcastEpisode.findMany({
            where: { podcastId },
            orderBy: { publishedAt: page.order },
            take: page.limit,
            skip: page.offset,
            include: {
                progress: { where: { userId } },
                downloads: { where: { userId } },
            },
        }),
        prisma.podcastEpisode.count({ where: { podcastId } }),
    ]);
    const episodes = rows.map((episode) => ({
        id: episode.id,
        title: episode.title,
        description: episode.description,
        duration: episode.duration,
        publishedAt: episode.publishedAt,
        episodeNumber: episode.episodeNumber,
        season: episode.season,
        imageUrl: episode.imageUrl,
        isDownloaded: episode.downloads.length > 0,
        progress: progressOf(episode.progress[0], episode.duration),
    }));
    return { episodes, total };
}

/** GET /podcasts/:id: a podcast the user subscribes to, with one page of episodes. */
router.get("/:id", async (req, res) => {
    try {
        const asked = await followedEpisodePage(req, res);
        if (!asked) return;
        const { id, limit, offset, order } = asked;

        const podcast = await prisma.podcast.findUnique({ where: { id } });
        if (!podcast) {
            return res.status(404).json({ error: "Podcast not found" });
        }
        const { episodes: episodesWithProgress, total: episodeTotal } = await episodePage(req.user!.id, id, { limit, offset, order });

        const categories = await namedCategories(podcast.categoryIds);
        res.json({
            id: podcast.id,
            title: podcast.title,
            author: podcast.author,
            description: podcast.description,
            coverUrl: podcast.imageUrl,
            feedUrl: podcast.feedUrl,
            genres: categories.map((c) => c.name),
            categories,
            itunesId: podcast.itunesId,
            // Kima has no episode auto-download; the iOS app still requires the field.
            autoDownloadEpisodes: false,
            // The first page of episodes, newest first unless ?order=oldest. episodeTotal says how many there are;
            // GET /:id/episodes serves the rest.
            episodes: episodesWithProgress,
            episodeTotal,
            episodeOffset: offset,
            episodeLimit: limit,
            isSubscribed: true,
        });
    } catch (error) {
        safeError(res, "Error fetching podcast", error);
    }
});

/**
 * GET /podcasts/:id/episodes: a page of one podcast's episodes, newest first, kept apart from the detail so the stable
 * part can be cached. Offset-based: an episode arriving between page fetches shows one duplicate.
 */
router.get("/:id/episodes", async (req, res) => {
    try {
        const asked = await followedEpisodePage(req, res);
        if (!asked) return;
        const { id, limit, offset, order } = asked;

        const { episodes, total } = await episodePage(req.user!.id, id, { limit, offset, order });
        res.json({ episodes, total, offset, limit });
    } catch (error) {
        safeError(res, "Error fetching podcast episodes", error);
    }
});

/** GET /podcasts/:podcastId/episodes/:episodeId/next — what plays after this episode: the show's next episode by
 * release date that this user has not finished, or `{ episode: null }` at the end of the show. 404 for an episode
 * that is not the show's. */
router.get("/:podcastId/episodes/:episodeId/next", async (req, res) => {
    try {
        const { podcastId, episodeId } = req.params;
        const userId = req.user!.id;
        const current = await prisma.podcastEpisode.findFirst({
            where: { id: episodeId, podcastId },
            select: { id: true, publishedAt: true, podcast: { select: { id: true, title: true, imageUrl: true } } },
        });
        if (!current) return res.status(404).json({ error: "Episode not found" });

        const next = await prisma.podcastEpisode.findFirst({
            where: {
                podcastId,
                OR: [
                    { publishedAt: { gt: current.publishedAt } },
                    { publishedAt: current.publishedAt, id: { gt: current.id } },
                ],
                NOT: { progress: { some: { userId, isFinished: true } } },
            },
            orderBy: [{ publishedAt: "asc" }, { id: "asc" }],
            include: { progress: { where: { userId } } },
        });
        if (!next) return res.json({ episode: null });

        res.json({
            podcast: { id: current.podcast.id, title: current.podcast.title, coverUrl: current.podcast.imageUrl },
            episode: {
                id: next.id,
                title: next.title,
                duration: next.duration,
                publishedAt: next.publishedAt,
                coverUrl: next.imageUrl,
                progress: progressOf(next.progress[0], next.duration),
            },
        });
    } catch (error) {
        safeError(res, "Error finding the next episode", error);
    }
});

/** Follow a stored show; following it twice is following it once. */
async function follow(userId: string, podcast: { id: string; title: string }) {
    const { count } = await prisma.podcastSubscription.createMany({
        data: [{ userId, podcastId: podcast.id }],
        skipDuplicates: true,
    });
    if (count > 0) await forgetSearches(userId);
    return {
        success: true,
        podcast: { id: podcast.id, title: podcast.title },
        message: count > 0 ? "Subscribed successfully" : "Already subscribed",
    };
}

/** The same feed address, as Apple and a feed write it: scheme, the host's letter case and a trailing slash aside. */
const sameFeed = (a: string, b: string) => {
    const key = (url: string) => {
        try {
            const u = new URL(url.trim());
            return `${u.host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
        } catch {
            return url.trim();
        }
    };
    return key(a) === key(b);
};

/** `candidate` when Apple says that id names `feedUrl`; null otherwise, or when Apple cannot be asked. */
async function appleIdFor(candidate: string | null, feedUrl: string): Promise<string | null> {
    if (!candidate || !/^\d+$/.test(candidate)) return null;
    try {
        const show = (await lookupShows([candidate])).get(candidate);
        return show?.feedUrl && sameFeed(show.feedUrl, feedUrl) ? candidate : null;
    } catch (error) {
        logger.warn(`[PODCAST] Could not confirm Apple id ${candidate}; storing the show without it: ${(error as Error).message}`);
        return null;
    }
}

/** A follow or removal must not leave a search answer from before it cached; a cache failure never fails either. */
async function forgetSearches(userId: string) {
    await forgetSearchesOf(userId).catch((error) => logger.warn(`[PODCAST] Could not clear cached searches: ${error.message}`));
}

const subscribeBody = z
    .object({ feedUrl: z.string().nullish(), itunesId: z.union([z.string(), z.number()]).nullish() })
    .refine((body) => Boolean(body.feedUrl) || Boolean(body.itunesId), "feedUrl or itunesId required");

/**
 * POST /podcasts/subscribe
 * Subscribe to a podcast by RSS feed URL or iTunes ID
 */
router.post("/subscribe", async (req, res) => {
    try {
        const body = subscribeBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { feedUrl, itunesId } = body.data;

        const appleId = itunesId === undefined || itunesId === null || itunesId === "" ? null : String(itunesId);
        const userId = req.user!.id;

        // A show already here is followed as it is, found by either of its keys: Apple can give a show a new feed
        // address, and the preview finds it by its Apple id.
        const existing = async (url: string | null) =>
            prisma.podcast.findFirst({
                where: { OR: [...(url ? [{ feedUrl: url }] : []), ...(appleId ? [{ itunesId: appleId }] : [])] },
            });
        let podcast = await existing(feedUrl || null);
        if (podcast) return res.json(await follow(userId, podcast));

        // Only an Apple id given (checked above that one of the two is): Apple names the feed.
        const finalFeedUrl: string | null = feedUrl || ((await lookupShows([appleId!])).get(appleId!)?.feedUrl ?? null);
        if (!finalFeedUrl) {
            return res.status(404).json({ error: "Podcast not found in iTunes" });
        }
        if (!feedUrl) {
            podcast = await existing(finalFeedUrl);
            if (podcast) return res.json(await follow(userId, podcast));
        }

        // SSRF validation: block internal/private addresses
        const ssrfError = await validateUrlForFetch(finalFeedUrl);
        if (ssrfError) {
            return res.status(400).json({ error: `Invalid feed URL: ${ssrfError}` });
        }

        const subscribeResult = await rssParserService.parseFeed(finalFeedUrl);
        const { podcast: podcastData, episodes } = subscribeResult;

        // Create podcast in database. Apple ids are unique and the preview finds shows by them, so one is stored only
        // when Apple says it names this feed: the client and the feed itself can each claim any show's id.
        const feedDeclared = podcastData.itunesId ? String(podcastData.itunesId) : null;
        const finalItunesId =
            (await appleIdFor(appleId, finalFeedUrl)) ?? (feedDeclared !== appleId ? await appleIdFor(feedDeclared, finalFeedUrl) : null);

        try {
            podcast = await prisma.podcast.create({
                data: {
                    feedUrl: finalFeedUrl,
                    title: podcastData.title,
                    author: podcastData.author,
                    description: podcastData.description,
                    imageUrl: podcastData.imageUrl,
                    itunesId: finalItunesId,
                    language: podcastData.language,
                    explicit: podcastData.explicit || false,
                    episodeCount: distinctEpisodes(episodes),
                    feedEtag: subscribeResult.etag || null,
                    feedLastModified: subscribeResult.lastModified || null,
                },
            });
        } catch (error) {
            // Two follows of a new show at once: the other request stored it first.
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
            const stored = await prisma.podcast.findFirst({
                where: { OR: [{ feedUrl: finalFeedUrl }, ...(finalItunesId ? [{ itunesId: finalItunesId }] : [])] },
            });
            if (!stored) throw error;
            return res.json(await follow(userId, stored));
        }

        await assignCategories(podcast.id, finalItunesId, podcastData.categoryNames);

        await prisma.podcastEpisode.createMany({
            data: episodes.map((ep) => episodeRow(podcast!.id, ep)),
            skipDuplicates: true,
        });

        res.json(await follow(userId, podcast));
    } catch (error: any) {
        // A feed or Apple failing is never the server failing (utils/upstream): nothing there → 404; the host or Apple
        // not answering → 502; a host that answered with something that is not a feed → 422.
        const failure = upstreamFailure(error);
        if (failure === "missing") {
            return res.status(404).json({ error: "Nothing was found at that feed address" });
        }
        if (failure === "down" && upstreamUnreachable(error)) {
            return res.status(502).json({ error: "The show's feed or Apple Podcasts did not answer; try again shortly" });
        }
        if (error instanceof FeedReadError) {
            return res.status(422).json({
                error: "Podcast feed could not be read",
                detail: error.message,
            });
        }
        appleFailure(res, "Error subscribing to podcast", error);
    }
});

/**
 * DELETE /podcasts/:id/unsubscribe
 * Unsubscribe from a podcast
 */
router.delete("/:id/unsubscribe", async (req, res) => {
    try {
        const { id } = req.params;

        logger.debug(`[PODCAST] ${req.user!.username} unsubscribes from ${id}`);

        const deleted = await prisma.podcastSubscription.deleteMany({
            where: {
                userId: req.user!.id,
                podcastId: id,
            },
        });

        if (deleted.count === 0) {
            return res
                .status(404)
                .json({ error: "Not subscribed to this podcast" });
        }

        // Also delete user's progress for this podcast
        await prisma.podcastProgress.deleteMany({
            where: {
                userId: req.user!.id,
                episode: {
                    podcastId: id,
                },
            },
        });

        // Also delete any downloaded episodes
        await prisma.podcastDownload.deleteMany({
            where: {
                userId: req.user!.id,
                episode: {
                    podcastId: id,
                },
            },
        });

        // What this user was last playing, if it was one of this show's episodes: no device should restore a show
        // it no longer follows (the restore would only be told "not found").
        await prisma.playbackState.deleteMany({
            where: { userId: req.user!.id, playbackType: "podcast", podcastId: { startsWith: `${id}:` } },
        });

        await forgetSearches(req.user!.id);

        res.json({
            success: true,
            message: "Unsubscribed successfully",
        });
    } catch (error) {
        safeError(res, "Error unsubscribing from podcast", error);
    }
});

/**
 * GET /podcasts/:id/refresh
 * Manually refresh podcast feed to check for new episodes
 */
router.get("/:id/refresh", async (req, res) => {
    try {
        const { id } = req.params;

        const result = await refreshPodcastFeed(id);
        if (!result) return res.status(404).json({ error: "Podcast not found" });

        res.json({
            success: true,
            newEpisodesCount: result.newEpisodesCount,
            totalEpisodes: result.totalEpisodes,
            message: `Found ${result.newEpisodesCount} new episodes`,
        });
    } catch (error) {
        answerUpstreamFailure(res, "Error refreshing podcast", error, "The show's feed is gone", "The show's feed did not answer; try again shortly");
    }
});

/** GET /podcasts/:podcastId/episodes/:episodeId/stream
 * Stream a podcast episode (from local cache or RSS URL)
 * Auto-caches episodes in background for better seeking support */
router.get("/:podcastId/episodes/:episodeId/stream", async (req, res) => {
    try {
        const { podcastId, episodeId } = req.params;
        const userId = req.user?.id;
        // Resolved against the allowed origins, never just reflected (see resolveCorsOrigin in ./audiobooks).
        const corsOrigin = resolveCorsOrigin(req.headers.origin);

        logger.debug(`[PODCAST STREAM] ${podcastId}/${episodeId}, range ${req.headers.range || "none"}`);

        const episode = await prisma.podcastEpisode.findFirst({
            where: { id: episodeId, podcastId },
        });

        if (!episode) {
            return res.status(404).json({ error: "Episode not found" });
        }

        const range = req.headers.range;

        const { getCachedFilePath, downloadInBackground, isDownloading } =
            await import("../services/podcastDownload");

        const cachedPath = await getCachedFilePath(episodeId);

        const baseHeaders = {
            "Content-Type": episode.mimeType || "audio/mpeg",
            "Accept-Ranges": "bytes",
            "Cache-Control": "public, max-age=3600",
            ...corsHeaders(corsOrigin),
        };

        if (cachedPath) {
            logger.debug(`[PODCAST STREAM] From cache: ${cachedPath}`);
            try {
                const stats = await fs.promises.stat(cachedPath);
                const fileSize = stats.size;

                if (fileSize === 0) {
                    throw new Error("Cached file is empty");
                }

                if (range) {
                    const parsed = parseRangeHeader(range, fileSize);

                    if (!parsed.ok) {
                        if (parsed.reason === "multi") {
                            // RFC 9110: ignore multi-range, serve full file as 200
                            logger.debug(`[PODCAST STREAM] Multi-range ignored, serving the full file`);
                            pipeCachedFile(res, cachedPath, 200, {
                                ...baseHeaders,
                                "Content-Length": fileSize,
                            });
                        } else {
                            res.status(416).set({
                                "Content-Range": `bytes */${fileSize}`,
                            });
                            res.end();
                        }
                        return;
                    }

                    const { start, end } = parsed;

                    logger.debug(
                        `    Serving range: bytes ${start}-${end}/${fileSize}`
                    );

                    pipeCachedFile(
                        res,
                        cachedPath,
                        206,
                        {
                            ...baseHeaders,
                            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
                            "Content-Length": end - start + 1,
                        },
                        { start, end },
                    );
                    return;
                }

                logger.debug(`[PODCAST STREAM] Full file, ${fileSize} bytes`);
                pipeCachedFile(res, cachedPath, 200, {
                    ...baseHeaders,
                    "Content-Length": fileSize,
                });
                return;
            } catch (err: any) {
                logger.error(
                    "    Failed to stream from cache, falling back to RSS:",
                    err.message
                );
            }
        }

        // Not cached yet - trigger background download while streaming from RSS
        if (userId && !isDownloading(episodeId)) {
            logger.debug(`[PODCAST STREAM] Caching the episode in the background`);
            downloadInBackground(episodeId, episode.audioUrl, userId);
        }

        // SSRF protection: validate audio URL before fetching
        const ssrfError = await validateUrlForFetch(episode.audioUrl);
        if (ssrfError) {
            logger.warn(`[PODCAST STREAM] SSRF blocked: ${ssrfError} for ${episode.audioUrl}`);
            return res.status(400).json({ error: "Invalid audio URL" });
        }

        // Stream from the feed's host with the size it states for the copy it sends: a feed's declared enclosure
        // length can belong to another file, and the browser derives the episode's length from the size. Asked as
        // Kima, like the background download, because hosts that stitch ads in send each identity its own copy, so
        // the copy played is the copy cached and measured.
        logger.debug(`[PODCAST STREAM] From the feed: ${episode.audioUrl}`);

        const controller = new AbortController();
        res.on("close", () => {
            controller.abort();
        });
        const fetchUpstream = (rangeHeader?: string) =>
            axios.get(episode.audioUrl, {
                ...guardedAxios,
                headers: { "User-Agent": PODCAST_AUDIO_USER_AGENT, ...(rangeHeader && { Range: rangeHeader }) },
                responseType: "stream",
                decompress: false,
                validateStatus: (status) => status === 200 || status === 206 || status === 416,
                timeout: 30000,
                signal: controller.signal,
            });

        // One range is passed on as asked; several at once are answered with the whole file (RFC 9110).
        const singleRange = range && /^bytes=(\d+-\d*|-\d+)$/.test(range) ? range : undefined;
        let response;
        try {
            response = await fetchUpstream(singleRange);
        } catch (error: any) {
            if (axios.isCancel(error)) {
                logger.debug("    Request aborted by client");
                return;
            }
            if (!singleRange) throw error;
            // Some podcast CDNs refuse range requests outright; the whole file still plays.
            logger.debug(`[PODCAST STREAM] Range request failed (${error.response?.status || error.message}), streaming the whole file`);
            response = await fetchUpstream();
        }

        const contentRange = upstreamHeader(response.headers["content-range"]);
        if (response.status === 416) {
            response.data.destroy();
            res.status(416).set({ ...corsHeaders(corsOrigin), ...(contentRange && { "Content-Range": contentRange }) });
            res.end();
            return;
        }
        const contentLength = upstreamHeader(response.headers["content-length"]);
        res.writeHead(response.status, {
            ...baseHeaders,
            ...(contentLength && { "Content-Length": contentLength }),
            ...(response.status === 206 && contentRange && { "Content-Range": contentRange }),
        });
        pipeUpstream(res, response.data, "RSS stream");
    } catch (error) {
        // The host refusing or not having the file, or a redirect the guard refuses, is the episode being
        // unavailable; a host that is down or throttling is a bad gateway. Neither is a server failure.
        if (!res.headersSent) {
            answerUpstreamFailure(res, "Podcast stream error", error, "This episode is not available from its host", "The episode's host did not answer; try again shortly");
        } else {
            logger.error("Podcast stream error (headers already sent):", error);
        }
    }
});

/**
 * How far into an episode it counts as finished: what is left is outro, credits and ads. A chosen limit, not a measured
 * one.
 */
const FINISHED_AT = 0.95;

// Lenient on shape (numbers as strings, no duration) so no client the route already served is refused. A duration
// that is missing, null, zero or not a usable length is unknown: the position is stored and the stored length kept.
// A time is a number or a numeric string; null, "", booleans and arrays are not a time.
const secondsField = z.union([z.number(), z.string().trim().min(1).transform(Number)]).pipe(z.number().finite().min(0));

const progressSchema = z.object({
    currentTime: secondsField,
    duration: secondsField.nullish().catch(undefined).transform((d) => (d && d > 0 ? d : undefined)),
    isFinished: z.boolean().optional(),
});

/**
 * POST /podcasts/:podcastId/episodes/:episodeId/progress
 * Update playback progress for a podcast episode
 */
router.post("/:podcastId/episodes/:episodeId/progress", async (req, res) => {
    try {
        const { podcastId, episodeId } = req.params;
        const body = progressSchema.safeParse(req.body);
        if (!body.success) {
            return invalidRequest(req, res, body.error);
        }
        const { duration, isFinished } = body.data;
        const episode = await episodeOfShow(podcastId, episodeId, res);
        if (!episode) return;
        // Only the length sent with this save counts, for the clamp and for finished: a stored or feed length can
        // be minutes short of the audio (ads stitched in). A save without one is not clamped.
        const currentTime = duration ? Math.min(body.data.currentTime, duration) : body.data.currentTime;
        // Past FINISHED_AT of that length the episode is finished whatever the client said. Without one, only the
        // client's isFinished counts.
        const finished = isFinished === true || (duration !== undefined && duration > 0 && currentTime >= duration * FINISHED_AT);

        const progress = await prisma.podcastProgress.upsert({
            where: {
                userId_episodeId: {
                    userId: req.user!.id,
                    episodeId: episodeId,
                },
            },
            create: {
                userId: req.user!.id,
                episodeId: episodeId,
                currentTime,
                duration: duration ?? 0,
                isFinished: finished,
            },
            update: {
                currentTime,
                ...(duration !== undefined && { duration }),
                isFinished: finished,
                lastPlayedAt: new Date(),
            },
        });

        res.json({
            success: true,
            progress: progressOf(progress, episode.duration),
        });
    } catch (error) {
        safeError(res, "Error updating progress", error);
    }
});

/**
 * DELETE /podcasts/:podcastId/episodes/:episodeId/progress
 * Remove/reset progress for a podcast episode
 */
router.delete("/:podcastId/episodes/:episodeId/progress", async (req, res) => {
    try {
        const { podcastId, episodeId } = req.params;

        logger.debug(`[PODCAST PROGRESS] ${req.user!.username} clears progress on ${episodeId}`);

        if (!(await episodeOfShow(podcastId, episodeId, res))) return;

        await prisma.podcastProgress.deleteMany({
            where: {
                userId: req.user!.id,
                episodeId: episodeId,
            },
        });

        res.json({
            success: true,
            message: "Progress removed",
        });
    } catch (error) {
        safeError(res, "Error removing progress", error);
    }
});

/** GET /podcasts/:id/similar — shows on its own categories' charts (see similarShows). */
router.get("/:id/similar", async (req, res) => {
    try {
        const podcast = await prisma.podcast.findUnique({
            where: { id: req.params.id },
            select: { itunesId: true, categoryIds: true },
        });
        if (!podcast) {
            return res.status(404).json({ error: "Podcast not found" });
        }
        const shows = await similarShows(podcast);
        res.json(shows);
    } catch (error) {
        appleFailure(res, "Error fetching similar podcasts", error);
    }
});

const coverQuery = z.object({ token: z.string().optional() });

/** GET /podcasts/:id/cover and /podcasts/episodes/:episodeId/cover: old links (from when Kima served a cached copy)
 * can still be saved in a player's state. They redirect to the feed's own image through Kima's image proxy, as current
 * cover links load, so the page's image policy and colour sampling hold; a `token` comes along. */
function redirectToCoverProxy(req: Request, res: Response, imageUrl: string) {
    const asked = coverQuery.safeParse(req.query);
    if (!asked.success) return invalidRequest(req, res, asked.error);
    const params = new URLSearchParams({ url: imageUrl });
    if (asked.data.token !== undefined) params.set("token", asked.data.token);
    res.redirect(`${req.baseUrl.replace(/\/podcasts$/, "")}/library/cover-art?${params}`);
}

router.get("/:id/cover", async (req, res) => {
    try {
        const podcast = await prisma.podcast.findUnique({ where: { id: req.params.id }, select: { imageUrl: true } });
        if (!podcast?.imageUrl) return res.status(404).json({ error: "Cover not found" });
        redirectToCoverProxy(req, res, podcast.imageUrl);
    } catch (error) {
        safeError(res, "Error serving podcast cover", error);
    }
});

router.get("/episodes/:episodeId/cover", async (req, res) => {
    try {
        const episode = await prisma.podcastEpisode.findUnique({ where: { id: req.params.episodeId }, select: { imageUrl: true } });
        if (!episode?.imageUrl) return res.status(404).json({ error: "Cover not found" });
        redirectToCoverProxy(req, res, episode.imageUrl);
    } catch (error) {
        safeError(res, "Error serving episode cover", error);
    }
});

export default router;
