import { Router } from "express";
import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import { redisClient } from "../utils/redis";
import { listenedArtists } from "../services/stats/listens";
import { z } from "zod";
import { invalidRequest } from "../utils/errors";
import { limitField } from "./library/paging";
import type { Artist } from "@prisma/client";

const router = Router();

// Default 10, at least 1, at most 50: a value that is not a number is the default, not NaN.
const forYouQuery = z.object({ limit: limitField(10, 50) });

// GET /recommendations/for-you?limit=10
router.get("/for-you", async (req, res) => {
    try {
        const userId = req.user!.id;
        const query = forYouQuery.safeParse(req.query);
        if (!query.success) return invalidRequest(req, res, query.error);
        const limitNum = query.data.limit;

        // Every listen of a library song counts, whatever the state of its file: a song whose file has gone still says
        // what this person likes. A Discover song feeds nothing until its album is liked into the library.
        const listenArtists = await listenedArtists(userId, { take: 50 });

        // Count listens per artist (one entry per listen)
        const artistListenCounts = new Map<
            string,
            { artist: Artist; count: number }
        >();
        for (const artist of listenArtists) {
            const existing = artistListenCounts.get(artist.id);
            if (existing) {
                existing.count++;
            } else {
                artistListenCounts.set(artist.id, { artist, count: 1 });
            }
        }

        // Sort by listen count and get top 3 seed artists
        const topArtists = Array.from(artistListenCounts.values())
            .sort((a, b) => b.count - a.count)
            .slice(0, 3);

        if (topArtists.length === 0) {
            // No listening history, return empty recommendations
            return res.json({ artists: [] });
        }

        // Similar artists of each top artist: only ones the library does not own and never a seed itself, `limit` per
        // seed (enough for `limit` in all).
        const seedIds = topArtists.map(({ artist }) => artist.id);
        const perSeed = await Promise.all(
            seedIds.map((fromArtistId) =>
                prisma.similarArtist.findMany({
                    where: {
                        fromArtistId,
                        toArtistId: { notIn: seedIds },
                        toArtist: { ownedAlbums: { none: {} } },
                    },
                    orderBy: [{ weight: "desc" }, { toArtistId: "asc" }],
                    take: limitNum,
                    include: {
                        toArtist: {
                            select: {
                                id: true,
                                mbid: true,
                                name: true,
                                heroUrl: true,
                            },
                        },
                    },
                })
            )
        );

        // One ranking across the seeds: heaviest first, equal weights by artist id, so the same listener gets the same
        // page every time. An artist listed by more than one seed comes once, at its heaviest.
        const ranked = perSeed
            .flat()
            .sort((x, y) => y.weight - x.weight || (x.toArtistId < y.toArtistId ? -1 : x.toArtistId > y.toArtistId ? 1 : 0));
        const recommended = Array.from(
            new Map(ranked.map((row) => [row.toArtistId, row.toArtist])).values()
        ).slice(0, limitNum);

        const recommendedArtistIds = recommended.map((a) => a.id);
        const albumCounts = await prisma.album.groupBy({
            by: ["artistId"],
            where: { artistId: { in: recommendedArtistIds } },
            _count: { rgMbid: true },
        });
        const albumCountMap = new Map(
            albumCounts.map((ac) => [ac.artistId, ac._count.rgMbid])
        );

        // Pictures come from what is stored (the artist row, then the Redis cache), never a lookup during a page load.
        const cacheKeys = recommended
            .filter(a => !a.heroUrl)
            .map(a => `hero:${a.id}`);

        let cachedImages: (string | null)[] = [];
        if (cacheKeys.length > 0) {
            try {
                cachedImages = await redisClient.mget(cacheKeys);
            } catch {
                // Redis is down: these artists go out without a cached image.
            }
        }

        const cachedImageMap = new Map<string, string>();
        let cacheIndex = 0;
        for (const artist of recommended) {
            if (!artist.heroUrl) {
                const cached = cachedImages[cacheIndex];
                if (cached && cached !== "NOT_FOUND") {
                    cachedImageMap.set(artist.id, cached);
                }
                cacheIndex++;
            }
        }

        const artistsWithMetadata = recommended.map((artist) => {
            const coverArt = artist.heroUrl || cachedImageMap.get(artist.id) || null;

            return {
                ...artist,
                coverArt,
                albumCount: albumCountMap.get(artist.id) || 0,
            };
        });

        res.json({ artists: artistsWithMetadata });
    } catch (error) {
        logger.error("Get recommendations for you error:", error);
        res.status(500).json({ error: "Failed to get recommendations" });
    }
});

export default router;
