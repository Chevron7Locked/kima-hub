import { Router } from "express";
import { deleteAlbums } from "../../services/library/albumDelete";
import { prisma, Prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { deezerService } from "../../services/deezer";
import { lidarrService } from "../../services/lidarr";
import { z } from "zod";
import { invalidRequest, safeError } from "../../utils/errors";
import { LINKED_OUT_REFUSAL, isBehindLinkOut, removeEmptiedFolders, removeSongFiles } from "./trackPath";
import { limitField, offsetField } from "./paging";
import pLimit from "p-limit";
import { toAudioFeaturesDTO } from "../../utils/audioFeatures";
import { collectionAlbumWhere, collectionFilter, yourDiscoverRgMbids } from "../../services/libraryFilters";

// Alphabetical sorts use `sortName` (article-stripped, unaccented,
// lowercased), written wherever a title or displayTitle is written.
const ALBUM_SORT_MAP: Record<string, any> = {
  name: { sortName: "asc" as const },
  "name-desc": { sortName: "desc" as const },
  recent: { year: "desc" as const },
};

const router = Router();

// An unknown sort is the name sort; an unknown filter is the library (`collectionFilter`).
const albumsQuery = z.object({
  artistId: z.string().optional(),
  filter: z.string().optional(),
  sortBy: z.string().default("name"),
  limit: limitField(500),
  offset: offsetField,
});

router.get("/albums", async (req, res) => {
  try {
    const query = albumsQuery.safeParse(req.query);
    if (!query.success) return invalidRequest(req, res, query.error);
    const { artistId, filter, sortBy, limit, offset } = query.data;

    const orderBy = (Object.hasOwn(ALBUM_SORT_MAP, sortBy) && ALBUM_SORT_MAP[sortBy]) || {
      sortName: "asc" as const,
    };

    // The collection's "show" choice (collectionAlbumWhere): the library, this listener's Discover albums, or both.
    const show = collectionFilter(filter);
    const where: Prisma.AlbumWhereInput = {
      AND: [
        collectionAlbumWhere(show, show === "owned" ? [] : await yourDiscoverRgMbids(req.user!.id)),
        { tracks: { some: {} } },
        ...(artistId ? [{ artistId }] : []),
      ],
    };

    const [albumsData, total] = await Promise.all([
      prisma.album.findMany({
        where,
        skip: offset,
        take: limit,
        orderBy: [orderBy, { id: "asc" }],
        include: {
          artist: {
            select: {
              id: true,
              mbid: true,
              name: true,
            },
          },
        },
      }),
      prisma.album.count({ where }),
    ]);

    const albums = albumsData.map((album) => ({
      ...album,
      coverArt: album.coverUrl,
    }));

    res.json({
      albums,
      total,
      offset,
      limit,
    });
  } catch (error) {
    safeError(res, "Get albums", error);
  }
});

router.get("/albums/:id", async (req, res) => {
  try {
    const idParam = req.params.id;

    const album = await prisma.album.findFirst({
      where: {
        OR: [{ id: idParam }, { rgMbid: idParam }],
      },
      include: {
        artist: {
          select: {
            id: true,
            mbid: true,
            name: true,
          },
        },
        tracks: {
          orderBy: [
            { discNumber: { sort: Prisma.SortOrder.asc, nulls: "first" } },
            { trackNo: Prisma.SortOrder.asc },
          ],
        },
      },
    });

    if (!album) {
      return res.status(404).json({ error: "Album not found" });
    }

    const owned = await prisma.ownedAlbum.findUnique({
      where: {
        artistId_rgMbid: {
          artistId: album.artistId,
          rgMbid: album.rgMbid,
        },
      },
    });
    const isOwned = !!owned;

    const artistData = album.artist;

    let missingTracks: Array<{
      title: string;
      trackNumber: number | null;
      previewUrl: string | null;
    }> = [];

    if (album.rgMbid) {
      const lidarrMissingTracks = await lidarrService.getMissingTracksByAlbumMbid(
        album.rgMbid
      );

      if (lidarrMissingTracks.length > 0) {
        const previewLimit = pLimit(3);
        missingTracks = await Promise.all(
          lidarrMissingTracks.map((track) => previewLimit(async () => {
            let previewUrl: string | null = null;
            if (artistData?.name) {
              previewUrl = await deezerService.getTrackPreview(
                artistData.name,
                track.title
              );
            }
            return {
              title: track.title,
              trackNumber: track.trackNumber,
              previewUrl,
            };
          }))
        );
      }
    }

    res.json({
      ...album,
      tracks: album.tracks.map((t) => ({
        ...t,
        audioFeatures: toAudioFeaturesDTO(t),
      })),
      artist: artistData,
      owned: isOwned,
      coverArt: album.coverUrl,
      missingTracks,
    });
  } catch (error) {
    logger.error("Get album error:", error);
    res.status(500).json({ error: "Failed to fetch album" });
  }
});

router.delete("/albums/:id", async (req, res) => {
  try {
    const album = await prisma.album.findUnique({
      where: { id: req.params.id },
      include: {
        artist: true,
        tracks: true,
      },
    });

    if (!album) {
      return res.status(404).json({ error: "Album not found" });
    }

    if (album.tracks.some((t) => t.filePath && isBehindLinkOut(t.filePath))) {
      return res.status(409).json({ error: LINKED_OUT_REFUSAL });
    }

    // The database first: files removed before a delete that then fails would leave rows with no files. A file that
    // will not go is logged below and never undoes the delete.
    await deleteAlbums([album.id]);

    const { deletedFiles, filesNotRemoved, removedPaths } = removeSongFiles(album.tracks.map((t) => t.filePath));
    removeEmptiedFolders(removedPaths);

    logger.debug(
      `[DELETE] Deleted album: ${album.title} (${deletedFiles} files)`,
    );

    res.json({
      message: "Album deleted successfully",
      deletedFiles,
      filesNotRemoved,
    });
  } catch (error) {
    logger.error("Delete album error:", error);
    res.status(500).json({ error: "Failed to delete album" });
  }
});

export default router;
