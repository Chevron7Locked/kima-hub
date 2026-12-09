import { Router, type Request, type Response } from "express";
import { logger } from "../utils/logger";
import { programmaticPlaylistService } from "../services/mixes";
import { nightZone } from "../services/mixes/nightPlays";
import {
    moodBucketService,
    VALID_MOODS,
    MoodType,
} from "../services/moodBucketService";
import { prisma } from "../utils/db";
import { redisClient } from "../utils/redis";
import { z } from "zod";
import { rankForPosition } from "../utils/lexoRank";
import { announcePlaylistChange } from "../services/playlistEvents";
import { PLAYABLE_SONG, withPlayableIds } from "../utils/playableSong";
import { invalidRequest, refuseRequest } from "../utils/errors";

const router = Router();

/** How many songs a mood mix holds, whether the listener picks them or the mix is made for them. */
const MOOD_MIX_LIMIT = 15;

const zoneQuery = z.object({ tz: z.string().optional() });
const moodSaveBody = z.object({ trackIds: z.array(z.string()).max(MOOD_MIX_LIMIT).optional() });
const mixSaveBody = z.object({ name: z.string().nullish() });

/**
 * The listener's IANA time zone from `?tz=`, as GET /stats takes it: the night mixes (Late Night, Midnight Drive) read
 * "after dark" in it. Absent, the server's own zone is used (nightPlays.nightZone). Answers 400 and returns null for a
 * zone that is not text.
 */
function requestedZone(req: Request, res: Response): { tz?: string } | null {
    const parsed = zoneQuery.safeParse(req.query);
    if (parsed.success) return parsed.data;
    invalidRequest(req, res, parsed.error);
    return null;
}

const MIXES_CACHE_TTL = 3600; // 1 hour

function mixesCacheKey(userId: string): string {
    return `mixes:${userId}`;
}

/** How many zones' lists one listener's entry holds; a listener on more than this at once drops the oldest. */
const MAX_CACHED_ZONES = 4;

interface CachedZone {
    mixes: any[];
    /** When this list was built, ms since epoch. */
    at: number;
}

/**
 * The cache under `mixes:<userId>`: one list of mixes per time zone (the night mixes depend on it), so clients sending
 * different zones each get their own. An entry that cannot be read, or has no `zones`, is a miss, as is a Redis error.
 */
async function readZones(userId: string): Promise<Record<string, CachedZone>> {
    try {
        const cached = await redisClient.get(mixesCacheKey(userId));
        if (!cached) return {};
        const entry = JSON.parse(cached);
        return entry?.zones && typeof entry.zones === "object" && !Array.isArray(entry.zones) ? entry.zones : {};
    } catch (error) {
        logger.debug(`[Mixes] mixes cache unreadable for ${userId}: ${error instanceof Error ? error.message : error}`);
        return {};
    }
}

/** Stores `mixes` as this zone's list beside the other zones' still-fresh ones. Two zones built at the same moment can
 * drop each other's list; that costs one rebuild and never serves a wrong list, so no lock is taken. A failed write
 * does not fail the request. */
async function cacheMixes(userId: string, zone: string, mixes: any[]): Promise<void> {
    const kept = await readZones(userId);
    const now = Date.now();
    delete kept[zone];
    const fresh = Object.entries(kept).filter(([, z]) => now - z.at < MIXES_CACHE_TTL * 1000);
    const zones = Object.fromEntries([...fresh, [zone, { mixes, at: now }]].slice(-MAX_CACHED_ZONES));
    try {
        await redisClient.setex(mixesCacheKey(userId), MIXES_CACHE_TTL, JSON.stringify({ zones }));
    } catch (error) {
        logger.debug(`[Mixes] mixes cache not written for ${userId}: ${error instanceof Error ? error.message : error}`);
    }
}

/** All of the user's mixes: Redis first (the list built for the same zone), regenerated and cached on a miss. */
async function getMixesForUser(userId: string, requested?: string): Promise<any[]> {
    const zone = await nightZone(requested);
    const hit = (await readZones(userId))[zone];
    if (hit && Array.isArray(hit.mixes) && typeof hit.at === "number" && Date.now() - hit.at < MIXES_CACHE_TTL * 1000) {
        return hit.mixes;
    }

    const mixes = await programmaticPlaylistService.generateAllMixes(userId, false, new Date(), zone);
    await cacheMixes(userId, zone, mixes);
    return mixes;
}

/** Full track rows for the given ids, in the order the ids list them. */
async function loadTracksInMixOrder(trackIds: string[]): Promise<any[]> {
    // Playable songs only: a mix kept from before a song went corrupt or its album left the library never plays it.
    const tracks = await prisma.track.findMany({
        where: { id: { in: trackIds }, ...PLAYABLE_SONG },
        include: {
            album: {
                include: {
                    artist: {
                        select: { id: true, name: true, mbid: true },
                    },
                },
            },
        },
    });
    const byId = new Map(tracks.map((t) => [t.id, t]));
    return trackIds.flatMap((id) => byId.get(id) ?? []);
}

/** The signed-in person's mix named by `:id`; answers 404 (or 400) and returns undefined when they have no such mix. */
async function ownMixOr404(req: Request<{ id: string }>, res: Response) {
    const zone = requestedZone(req, res);
    if (!zone) return undefined;
    const mixes = await getMixesForUser(req.user!.id, zone.tz);
    const mix = mixes.find((m: any) => m.id === req.params.id);
    if (!mix) res.status(404).json({ error: "Mix not found" });
    return mix;
}

/** A mix with its songs, in the order the mix lists them. */
async function mixWithTracks(mix: { trackIds: string[] }) {
    return { ...mix, tracks: await loadTracksInMixOrder(mix.trackIds) };
}

router.get("/", async (req, res) => {
    try {
        const userId = req.user!.id;
        const zone = requestedZone(req, res);
        if (!zone) return;

        res.json(await getMixesForUser(userId, zone.tz));
    } catch (error) {
        logger.error("Get mixes error:", error);
        res.status(500).json({ error: "Failed to get mixes" });
    }
});

router.get("/mood/buckets/presets", async (_req, res) => {
    try {
        const presets = await moodBucketService.getMoodPresets();
        res.json(presets);
    } catch (error) {
        logger.error("Get mood presets error:", error);
        res.status(500).json({ error: "Failed to get mood presets" });
    }
});

router.get("/mood/buckets/:mood", async (req, res) => {
    try {
        const mood = req.params.mood as MoodType;

        if (!VALID_MOODS.includes(mood)) {
            return refuseRequest(req, res, "mood: not one of the known moods");
        }

        // Skip what this user was already served and remember what this mix goes out with, as one step, so two
        // requests at once are given different mixes.
        const mix = await moodBucketService.serveMoodMix(req.user!.id, mood, MOOD_MIX_LIMIT);

        if (!mix) {
            return res.status(400).json({
                error: `Not enough tracks for mood: ${mood}`,
                suggestion: "Wait for more tracks to be analyzed",
            });
        }

        res.json(await mixWithTracks(mix));
    } catch (error) {
        logger.error("Get mood bucket mix error:", error);
        res.status(500).json({ error: "Failed to get mood mix" });
    }
});

router.post("/mood/buckets/:mood/save", async (req, res) => {
    try {
        const userId = req.user!.id;

        const mood = req.params.mood as MoodType;

        if (!VALID_MOODS.includes(mood)) {
            return refuseRequest(req, res, "mood: not one of the known moods");
        }

        // The listener's own picks, if sent; none makes a new mix.
        const body = moodSaveBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const { trackIds } = body.data;

        const savedMix = await moodBucketService.saveUserMoodMix(
            userId,
            mood,
            MOOD_MIX_LIMIT,
            trackIds
        );

        if (!savedMix && trackIds && trackIds.length > 0) {
            return res.status(400).json({
                error: "None of those songs can be saved: each is missing, corrupt or not in the library",
            });
        }
        if (!savedMix) {
            return res.status(400).json({
                error: `Not enough tracks for mood: ${mood}`,
                suggestion: "Wait for more tracks to be analyzed",
            });
        }

        // Invalidate mixes cache so home page refetches
        await redisClient.del(mixesCacheKey(userId));

        const orderedTracks = await loadTracksInMixOrder(savedMix.trackIds);

        logger.debug(
            `[MIXES] Saved mood bucket mix for user ${userId}: ${mood} (${savedMix.trackCount} tracks)`
        );

        res.json({
            success: true,
            mix: {
                ...savedMix,
                tracks: orderedTracks,
            },
        });
    } catch (error) {
        logger.error("Save mood bucket mix error:", error);
        res.status(500).json({ error: "Failed to save mood mix" });
    }
});

router.post("/refresh", async (req, res) => {
    try {
        const userId = req.user!.id;

        // Regenerate with random selection (not date-based) and replace this zone's list in the cache
        const asked = requestedZone(req, res);
        if (!asked) return;
        const zone = await nightZone(asked.tz);
        const mixes = await programmaticPlaylistService.generateAllMixes(
            userId,
            true,
            new Date(),
            zone
        );
        await cacheMixes(userId, zone, mixes);

        res.json({ message: "Mixes refreshed", mixes });
    } catch (error) {
        logger.error("Refresh mixes error:", error);
        res.status(500).json({ error: "Failed to refresh mixes" });
    }
});

router.post("/:id/save", async (req, res) => {
    try {
        const userId = req.user!.id;
        const mixId = req.params.id;
        const body = mixSaveBody.safeParse(req.body);
        if (!body.success) return invalidRequest(req, res, body.error);
        const customName = body.data.name;

        const mix = await ownMixOr404(req, res);
        if (!mix) return;

        const alreadySaved = async () => {
            const existing = await prisma.playlist.findFirst({ where: { userId, mixId: mix.id }, select: { id: true, name: true } });
            return existing
                ? res.status(409).json({ error: "Mix already saved as playlist", playlistId: existing.id, name: existing.name })
                : null;
        };
        if (await alreadySaved()) return;

        // Mixes are cached: a song deleted since the mix was made, or whose album has left the library (Discover songs
        // live only in Discover), is left out, in the mix's order otherwise; the same rule as loadTracksInMixOrder.
        const mixTrackIds: string[] = [...new Set<string>(mix.trackIds)];
        let saved: { playlist: { id: string; name: string }; trackIds: string[] } | null;
        try {
            saved = await withPlayableIds(mixTrackIds, async (present) => {
                const trackIds = mixTrackIds.filter((id) => present.has(id));
                if (trackIds.length === 0) return null;
                // One write: the playlist has all its songs or none, with positional ranks (it starts empty).
                const playlist = await prisma.playlist.create({
                    data: {
                        userId,
                        mixId: mix.id,
                        name: customName || mix.name,
                        isPublic: false,
                        items: {
                            create: trackIds.map((trackId, index) => ({
                                trackId,
                                sort: index,
                                rank: rankForPosition(index),
                            })),
                        },
                    },
                });
                return { playlist, trackIds };
            });
        } catch (error) {
            // Another save of this mix won the race: answer its 409.
            if ((error as { code?: string }).code === "P2002" && (await alreadySaved())) return;
            throw error;
        }
        if (!saved) {
            return res.status(422).json({ error: "None of this mix's songs are in the library any more" });
        }
        const { playlist, trackIds } = saved;

        logger.debug(
            `[MIXES] Saved mix ${mixId} as playlist ${playlist.id} (${trackIds.length} tracks)`
        );
        announcePlaylistChange(userId, playlist.id);

        res.json({
            id: playlist.id,
            name: playlist.name,
            trackCount: trackIds.length,
        });
    } catch (error) {
        logger.error("Save mix as playlist error:", error);
        res.status(500).json({ error: "Failed to save mix as playlist" });
    }
});

router.get("/:id", async (req, res) => {
    try {
        const mix = await ownMixOr404(req, res);
        if (!mix) return;

        res.json(await mixWithTracks(mix));
    } catch (error) {
        logger.error("Get mix error:", error);
        res.status(500).json({ error: "Failed to get mix" });
    }
});

export default router;
