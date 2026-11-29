import { Router } from "express";
import { withRetry } from "../utils/async";
import { logger } from "../utils/logger";
import { invalidRequest, refuseRequest, safeError } from "../utils/errors";
import { z } from "zod";
import { spotifyService } from "../services/spotify";
import { deezerService, DeezerPlaylistPreview } from "../services/deezer";
import { limitField } from "./library/paging";

const playlistSearchQuery = z.object({ q: z.string().min(2), limit: limitField(50, 100) });
const genrePlaylistsQuery = z.object({ limit: limitField(20, 50) });
const parseBody = z.object({ url: z.string().min(1) });
import { recogniseMusicLink, lacksLinkScheme, FULL_LINK_MESSAGE } from "../services/musicLink";

const router = Router();

/**
 * Unified playlist preview type
 */
interface PlaylistPreview {
    id: string;
    source: "deezer" | "spotify";
    type: "playlist";
    title: string;
    description: string | null;
    creator: string;
    imageUrl: string | null;
    trackCount: number;
    url: string;
}

/**
 * Convert Deezer playlist to unified format
 */
function deezerPlaylistToUnified(playlist: DeezerPlaylistPreview): PlaylistPreview {
    return {
        id: playlist.id,
        source: "deezer",
        type: "playlist",
        title: playlist.title,
        description: playlist.description,
        creator: playlist.creator,
        imageUrl: playlist.imageUrl,
        trackCount: playlist.trackCount,
        url: `https://www.deezer.com/playlist/${playlist.id}`,
    };
}

/**
 * GET /api/browse/playlists/search
 * Search for playlists on Deezer
 */
router.get("/playlists/search", async (req, res) => {
    try {
        const asked = playlistSearchQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { q: query, limit } = asked.data;
        logger.debug(`[Browse] Searching playlists for "${query}"...`);

        const playlists = await deezerService.searchPlaylists(query, limit);
        logger.debug(`[Browse] Search "${query}": ${playlists.length} results`);

        res.json({
            playlists: playlists.map(deezerPlaylistToUnified),
            total: playlists.length,
            query,
            source: "deezer",
        });
    } catch (error) {
        safeError(res, "Browse search playlists", error);
    }
});

/**
 * GET /api/browse/playlists/:id
 * Get full details of a Deezer playlist
 */
router.get("/playlists/:id", async (req, res) => {
    try {
        const { id } = req.params;
        // Deezer playlist ids are numbers; anything else cannot exist there.
        if (!/^\d+$/.test(id)) {
            return res.status(404).json({ error: "Playlist not found" });
        }
        const playlist = await withRetry(() => deezerService.getPlaylist(id));

        if (!playlist) {
            return res.status(404).json({ error: "Playlist not found" });
        }

        res.json({
            ...playlist,
            source: "deezer",
            url: `https://www.deezer.com/playlist/${id}`,
        });
    } catch (error) {
        safeError(res, "Playlist fetch", error);
    }
});

/**
 * GET /api/browse/genres/:id/playlists
 * Get playlists for a specific genre (by name search)
 */
router.get("/genres/:id/playlists", async (req, res) => {
    try {
        const genreId = parseInt(req.params.id);
        const asked = genrePlaylistsQuery.safeParse(req.query);
        if (!asked.success) return invalidRequest(req, res, asked.error);
        const { limit } = asked.data;

        const genres = await deezerService.getGenres();
        const genre = genres.find(g => g.id === genreId);

        if (!genre) {
            return res.status(404).json({ error: "Genre not found" });
        }

        const playlists = await deezerService.searchPlaylists(genre.name, limit);

        res.json({
            playlists: playlists.map(deezerPlaylistToUnified),
            total: playlists.length,
            genre: genre.name,
            source: "deezer",
        });
    } catch (error) {
        safeError(res, "Genre playlists", error);
    }
});

/** POST /api/browse/playlists/parse
 * Parse a Spotify or Deezer URL and return playlist info
 * This is the main entry point for URL-based imports */
router.post("/playlists/parse", async (req, res) => {
    try {
        const body = parseBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { url } = body.data;

        const link = recogniseMusicLink(url);
        if (link) {
            // The readers below only pull the id out of an address already known to be on the site.
            const deezerParsed = link.platform === "deezer" ? deezerService.parseUrl(link.url) : null;
            if (deezerParsed && deezerParsed.type === "playlist") {
                return res.json({
                    source: "deezer",
                    type: "playlist",
                    id: deezerParsed.id,
                    url: `https://www.deezer.com/playlist/${deezerParsed.id}`,
                });
            }

            const spotifyParsed = link.platform === "spotify" ? spotifyService.parseUrl(link.url) : null;
            if (spotifyParsed && spotifyParsed.type === "playlist") {
                return res.json({
                    source: "spotify",
                    type: "playlist",
                    id: spotifyParsed.id,
                    url: `https://open.spotify.com/playlist/${spotifyParsed.id}`,
                });
            }

            if (link.platform === "youtube" || link.platform === "youtubeMusic") {
                const listId = new URL(link.url).searchParams.get("list");
                if (listId) {
                    return res.json({
                        source: "youtube",
                        type: "playlist",
                        id: listId,
                        url: link.url,
                    });
                }
            }
        }

        if (lacksLinkScheme(url)) {
            return refuseRequest(req, res, "url: not a full http or https address", FULL_LINK_MESSAGE);
        }

        return refuseRequest(
            req,
            res,
            "url: not a supported playlist link",
            "Invalid or unsupported URL. Please provide a Spotify, Deezer, or YouTube playlist URL.",
        );
    } catch (error) {
        safeError(res, "Parse URL", error);
    }
});

/**
 * GET /api/browse/all
 * Get a combined view of featured content (playlists, genres)
 */
router.get("/all", async (_req, res) => {
    try {
        logger.debug("[Browse] Fetching browse content (playlists + genres)...");

        const [playlists, genres] = await Promise.all([
            deezerService.getFeaturedPlaylists(200),
            deezerService.getGenres(),
        ]);

        res.json({
            playlists: playlists.map(deezerPlaylistToUnified),
            genres,
            source: "deezer",
        });
    } catch (error) {
        safeError(res, "Browse all", error);
    }
});

export default router;
