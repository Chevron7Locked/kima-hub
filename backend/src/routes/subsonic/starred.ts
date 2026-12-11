import { Router, Request, Response } from "express";
import { prisma } from "../../utils/db";
import { PLAYABLE_SONG, withPlayableIds } from "../../utils/playableSong";
import { logger } from "../../utils/logger";
import { subsonicOk, subsonicError, SubsonicError, missingParam } from "../../utils/subsonicResponse";
import { SONG_WITH_ARTIST, mapSongs, wrap } from "./mappers";
import { one, many } from "../../utils/subsonicParams";
import { bumpTasteVersion } from "../../services/smartPlaylists/taste";

export const starredRouter = Router();

// getStarred2 and the legacy getStarred answer with the same songs under different keys. Which one answers is decided
// by the route it is mounted on, not by the request's path text (a router matches any letter case).
const starredRoute = (key: "starred2" | "starred") => wrap(async (req, res) => {
    const userId = req.user!.id;
    // Only playable songs.
    const liked = await prisma.likedTrack.findMany({
        where: { userId, track: PLAYABLE_SONG },
        include: {
            track: { include: SONG_WITH_ARTIST },
        },
        orderBy: [{ likedAt: "desc" }, { trackId: "asc" }],
    });

    const entries = await mapSongs(liked.map((l) => l.track));
    return subsonicOk(req, res, {
        [key]: {
            ...(liked.length > 0 ? {
                song: liked.map((l, i) => ({ ...entries[i], "@_starred": l.likedAt.toISOString() })),
            } : {}),
        },
    });
});
starredRouter.all("/getStarred2.view", starredRoute("starred2"));
starredRouter.all("/getStarred.view", starredRoute("starred"));

starredRouter.all("/setRating.view", wrap(async (req, res) => {
    const id = one(req, "id");
    const ratingRaw = one(req, "rating");
    if (!id) return missingParam(req, res, "id");
    if (ratingRaw === undefined) return missingParam(req, res, "rating");

    const rating = parseInt(ratingRaw, 10);
    if (!Number.isInteger(rating) || rating < 0 || rating > 5) {
        return subsonicError(req, res, SubsonicError.GENERIC, "rating must be an integer between 0 and 5");
    }

    const userId = req.user!.id;
    // A song the app is never offered (Discover, missing, corrupt) is skipped like one that is not there.
    const track = await prisma.track.findFirst({ where: { id, ...PLAYABLE_SONG }, select: { id: true } });

    // Kima stores binary preference (liked/unliked). Ratings 1..5 map to liked, 0 removes.
    if (track) {
        if (rating === 0) {
            const removed = await prisma.likedTrack.deleteMany({ where: { userId, trackId: id } });
            if (removed.count > 0) await bumpTasteVersion(userId);
        } else {
            await prisma.likedTrack.upsert({
                where: { userId_trackId: { userId, trackId: id } },
                create: { userId, trackId: id },
                update: {},
            });
            await bumpTasteVersion(userId);
        }
    }

    return subsonicOk(req, res);
}));

/** The song ids a star or unstar names, or null once the refusal is sent. Kima keeps song likes only, so an album or
 * artist id is refused even beside song ids (an ok would show the app a star that is never stored), and a request
 * naming nothing is missing its parameter. */
function songIdsOrRefuse(req: Request, res: Response): string[] | null {
    const ids = many(req, "id");
    if (many(req, "albumId").length > 0 || many(req, "artistId").length > 0) {
        subsonicError(req, res, SubsonicError.GENERIC, "starring albums and artists isn't supported");
        return null;
    }
    if (ids.length === 0) {
        missingParam(req, res, "id");
        return null;
    }
    return ids;
}

starredRouter.all("/star.view", wrap(async (req, res) => {
    const userId = req.user!.id;
    const ids = songIdsOrRefuse(req, res);
    if (!ids) return;

    // A song the app is never offered (Discover, missing, corrupt) is skipped like one that is not there.
    // One write for every song; a song already liked is left as it is, so a retry is safe. A song deleted between the
    // read and the write is caught by a second read of the playable songs, and the rest are still starred.
    let starred = 0;
    try {
        starred = await withPlayableIds(ids, async (playable) => {
            const { count } = await prisma.likedTrack.createMany({
                data: [...playable].map((trackId) => ({ userId, trackId })),
                skipDuplicates: true,
            });
            return count;
        });
    } catch (err) {
        logger.warn(`[Subsonic] star failed for ${ids.join(",")}:`, err);
        return subsonicError(req, res, SubsonicError.GENERIC, "Failed to star track");
    }
    // Songs first liked here change what a smart playlist of theirs can hold.
    if (starred > 0) await bumpTasteVersion(userId);
    return subsonicOk(req, res);
}));

starredRouter.all("/unstar.view", wrap(async (req, res) => {
    const userId = req.user!.id;
    const ids = songIdsOrRefuse(req, res);
    if (!ids) return;

    const removed = await prisma.likedTrack.deleteMany({
        where: { userId, trackId: { in: ids } },
    });
    // Likes taken away change what a smart playlist of theirs can hold.
    if (removed.count > 0) await bumpTasteVersion(userId);
    return subsonicOk(req, res);
}));
