import { Router, type Request, type Response } from "express";
import type { Playlist } from "@prisma/client";
import { rankForPosition } from "../../utils/lexoRank";
import { allocateAppendRanks, deletePlaylist, lockPlaylist, nextSort, replaceItems } from "../../services/playlistService";
import { prisma } from "../../utils/db";
import { subsonicOk, subsonicError, SubsonicError } from "../../utils/subsonicResponse";
import { mapSongs, wrap } from "./mappers";
import { announcePlaylistChange } from "../../services/playlistEvents";
import { PLAYABLE_SONG, playableSongSql, withPlayableIds } from "../../utils/playableSong";
import { one, many } from "../../utils/subsonicParams";

export const playlistRouter = Router();

/**
 * A Subsonic client sees only a playlist's playable songs: its entries, counts, length and the indexes it removes by
 * all leave the others out. They stay in the playlist (the web marks them unavailable) and return when their file does.
 */
const SHOWN = { track: PLAYABLE_SONG } as const;

/** The playlist a client named in `param` when it is the caller's. Replies itself, and gives null, when `param` is
 * missing, the playlist is not there, or it is another person's. */
async function ownPlaylist(req: Request, res: Response, param: "id" | "playlistId"): Promise<Playlist | null> {
    const id = one(req, param);
    if (!id) {
        subsonicError(req, res, SubsonicError.MISSING_PARAM, `${param} is required`);
        return null;
    }
    const playlist = await prisma.playlist.findUnique({ where: { id } });
    if (!playlist) {
        subsonicError(req, res, SubsonicError.NOT_FOUND, "Playlist not found");
        return null;
    }
    if (playlist.userId !== req.user!.id) {
        subsonicError(req, res, SubsonicError.NOT_AUTHORIZED, "Access denied");
        return null;
    }
    return playlist;
}

// ===================== PLAYLISTS =====================

/** The songs a client is shown in each of these playlists and their total length, summed in the database. */
async function shownTotals(playlistIds: string[]): Promise<Map<string, { songCount: number; duration: number }>> {
    if (playlistIds.length === 0) return new Map();
    const rows = await prisma.$queryRaw<{ playlistId: string; songCount: number; duration: number }[]>`
        SELECT i."playlistId", COUNT(*)::int AS "songCount", COALESCE(SUM(t.duration), 0)::float8 AS duration
          FROM "PlaylistItem" i
          JOIN "Track" t ON t.id = i."trackId"
          JOIN "Album" al ON al.id = t."albumId"
         WHERE i."playlistId" = ANY(${playlistIds}::text[]) AND ${playableSongSql("t", "al")}
         GROUP BY i."playlistId"`;
    return new Map(rows.map((r) => [r.playlistId, r]));
}

playlistRouter.all("/getPlaylists.view", wrap(async (req, res) => {
    const userId = req.user!.id;

    const playlists = await prisma.playlist.findMany({
        where: { OR: [{ userId }, { isPublic: true }] },
        include: { user: { select: { username: true } } },
        orderBy: { createdAt: "desc" },
    });
    const totals = await shownTotals(playlists.map((pl) => pl.id));

    return subsonicOk(req, res, {
        playlists: {
            playlist: playlists.map((pl) => ({
                "@_id": pl.id,
                "@_name": pl.name,
                "@_songCount": totals.get(pl.id)?.songCount ?? 0,
                "@_duration": Math.round(totals.get(pl.id)?.duration ?? 0),
                "@_public": pl.isPublic,
                "@_owner": pl.user.username,
                "@_created": pl.createdAt.toISOString(),
                "@_changed": pl.updatedAt.toISOString(),
            })),
        },
    });
}));

/** A playlist with its owner's name and its playable songs in order, each with album and artist. */
function loadPlaylist(id: string) {
    return prisma.playlist.findUnique({
        where: { id },
        include: {
            user: { select: { username: true } },
            items: {
                where: SHOWN,
                orderBy: { rank: "asc" },
                include: { track: { include: { album: { include: { artist: true } } } } },
            },
        },
    });
}

async function playlistReply(playlist: NonNullable<Awaited<ReturnType<typeof loadPlaylist>>>) {
    const entries = await mapSongs(playlist.items.map(({ track }) => track));
    return {
        "@_id": playlist.id,
        "@_name": playlist.name,
        "@_songCount": playlist.items.length,
        "@_duration": Math.round(playlist.items.reduce((sum, i) => sum + (i.track.duration ?? 0), 0)),
        "@_public": playlist.isPublic,
        "@_owner": playlist.user.username,
        "@_created": playlist.createdAt.toISOString(),
        "@_changed": playlist.updatedAt.toISOString(),
        ...(entries.length > 0 ? { entry: entries } : {}),
    };
}

playlistRouter.all("/getPlaylist.view", wrap(async (req, res) => {
    const id = one(req, "id");
    if (!id) {
        return subsonicError(req, res, SubsonicError.MISSING_PARAM, "id is required");
    }

    const playlist = await loadPlaylist(id);

    if (!playlist) {
        return subsonicError(req, res, SubsonicError.NOT_FOUND, "Playlist not found");
    }

    if (playlist.userId !== req.user!.id && !playlist.isPublic) {
        return subsonicError(req, res, SubsonicError.NOT_AUTHORIZED, "Access denied");
    }

    return subsonicOk(req, res, { playlist: await playlistReply(playlist) });
}));

const SONG_NOT_FOUND = { code: SubsonicError.NOT_FOUND, message: "Song not found" } as const;

/**
 * Runs `write` only when every id names a playable song; a change naming one that is not is refused whole, as not
 * found, and so is one whose song was deleted before the write. `write` must be safe to run twice.
 */
async function whenAllPlayable<T extends object>(ids: string[], write: () => Promise<T>): Promise<T | typeof SONG_NOT_FOUND> {
    const unique = [...new Set(ids)];
    return withPlayableIds(unique, async (playable) => (unique.every((id) => playable.has(id)) ? write() : SONG_NOT_FOUND));
}

playlistRouter.all("/createPlaylist.view", wrap(async (req, res) => {
    const playlistId = one(req, "playlistId");
    const name = one(req, "name");
    const userId = req.user!.id;

    const songIds = many(req, "songId");
    type Made = { id: string; changed: boolean } | { code: number; message: string };
    const made: Made = await whenAllPlayable(songIds, async (): Promise<Made> => {
        if (playlistId) {
            const playlist = await prisma.playlist.findUnique({ where: { id: playlistId } });
            if (!playlist) return { code: SubsonicError.NOT_FOUND, message: "Playlist not found" };
            if (playlist.userId !== userId) return { code: SubsonicError.NOT_AUTHORIZED, message: "Access denied" };

            // Replacing rewrites every entry (new ids, even for the same songs): devices are told unless nothing was
            // there before or after. The client replaces only the songs it was shown; the hidden ones are kept, after
            // them, so a song whose file comes back is not lost to a client that saved the playlist meanwhile.
            const changed = await prisma.$transaction(async (tx) => {
                await lockPlaylist(tx, playlistId);
                const hidden = (
                    await tx.playlistItem.findMany({
                        where: { playlistId, NOT: SHOWN },
                        orderBy: { rank: "asc" },
                        select: { trackId: true },
                    })
                ).map((item) => item.trackId);
                // rank is the playlist order and must be unique per playlist; a song named twice is two entries. The
                // entries an import still waits for keep their ranks, which the client never saw, and the songs go
                // around them.
                return replaceItems(tx, playlistId, songIds, hidden);
            });
            return { id: playlistId, changed };
        }
        if (!name) return { code: SubsonicError.MISSING_PARAM, message: "playlistId or name is required" };
        // One write: the playlist exists with all its songs or not at all. A song named twice is kept twice, in the
        // order given.
        const playlist = await prisma.playlist.create({
            data: {
                userId,
                name,
                isPublic: false,
                items: {
                    create: songIds.map((trackId, index) => ({
                        trackId,
                        sort: index,
                        rank: rankForPosition(index),
                    })),
                },
            },
        });
        return { id: playlist.id, changed: true };
    });
    if ("code" in made) return subsonicError(req, res, made.code, made.message);
    const resolvedPlaylistId = made.id;
    const changed = made.changed;

    if (changed) announcePlaylistChange(userId, resolvedPlaylistId);

    // The whole playlist, as getPlaylist shows it (OpenSubsonic, since 1.14.0).
    const created = await loadPlaylist(resolvedPlaylistId);
    if (!created) {
        return subsonicError(req, res, SubsonicError.NOT_FOUND, "Playlist not found after creation");
    }
    return subsonicOk(req, res, { playlist: await playlistReply(created) });
}));

playlistRouter.all("/updatePlaylist.view", wrap(async (req, res) => {
    const playlist = await ownPlaylist(req, res, "playlistId");
    if (!playlist) return;
    const playlistId = playlist.id;

    const updateData: { name?: string; isPublic?: boolean } = {};

    const name = one(req, "name");
    // A blank name leaves the name as it is, as the reference server and Navidrome do.
    if (name !== undefined && name.trim() !== "") {
        updateData.name = name;
    }

    const publicParam = one(req, "public");
    if (publicParam !== undefined) {
        updateData.isPublic = publicParam === "true";
    }

    const songIdsToAdd = many(req, "songIdToAdd");
    // Whole numbers only (`2abc` is not 2), each index once; one past the end is dropped where the entries are read.
    const indexesToRemove = [
        ...new Set(
            many(req, "songIndexToRemove")
                .filter((v) => /^\d+$/.test(v))
                .map((v) => Number(v)),
        ),
    ];

    // One transaction: the name, the visibility and the songs change together or not at all.
    const outcome = await whenAllPlayable(songIdsToAdd, () => prisma.$transaction(async (tx) => {
        let count = 0;
        let songRows = 0;
        if (indexesToRemove.length > 0 || songIdsToAdd.length > 0) await lockPlaylist(tx, playlistId);

        if (Object.keys(updateData).length > 0) {
            await tx.playlist.update({ where: { id: playlistId }, data: updateData });
            count += 1;
        }

        if (indexesToRemove.length > 0) {
            // The indexes count the entries the client was shown.
            const currentItems = await tx.playlistItem.findMany({
                where: { playlistId, ...SHOWN },
                orderBy: { rank: "asc" },
                select: { id: true },
            });
            const idsToDelete = indexesToRemove
                .filter((i) => i >= 0 && i < currentItems.length)
                .map((i) => currentItems[i].id);
            if (idsToDelete.length > 0) {
                const removed = (await tx.playlistItem.deleteMany({ where: { id: { in: idsToDelete } } })).count;
                count += removed;
                songRows += removed;
            }
        }

        if (songIdsToAdd.length > 0) {
            const firstSort = await nextSort(tx, playlistId);
            const ranks = await allocateAppendRanks(tx, playlistId, songIdsToAdd.length);
            const rows = songIdsToAdd.map((trackId, index) => ({
                playlistId,
                trackId,
                sort: firstSort + index,
                rank: ranks[index],
            }));

            const added = (await tx.playlistItem.createMany({ data: rows })).count;
            count += added;
            songRows += added;
        }
        // A write to the songs moves the playlist's changed time with it (a rename or a visibility change already
        // does).
        if (songRows > 0) await tx.playlist.update({ where: { id: playlistId }, data: { updatedAt: new Date() } });
        return { count };
    }));
    if ("code" in outcome) return subsonicError(req, res, outcome.code, outcome.message);

    if (outcome.count > 0) announcePlaylistChange(req.user!.id, playlistId);
    return subsonicOk(req, res);
}));

playlistRouter.all("/deletePlaylist.view", wrap(async (req, res) => {
    const playlist = await ownPlaylist(req, res, "id");
    if (!playlist) return;
    const id = playlist.id;

    await deletePlaylist(id);
    announcePlaylistChange(req.user!.id, id, true);

    return subsonicOk(req, res);
}));
