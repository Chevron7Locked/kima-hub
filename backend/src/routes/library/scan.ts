import { Router } from "express";
import type { Prisma, Track } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { config } from "../../config";
import { scanQueue } from "../../workers/queues";
import { requestRefile, requestScan } from "../../workers/scanRequest";
import { organizeSingles } from "../../workers/organizeSingles";
import { z } from "zod";
import { invalidRequest } from "../../utils/errors";
import { limitField, offsetField } from "./paging";
import { updateArtistCounts } from "../../services/artistCountsService";
import { markLibraryChangedQuietly } from "../../services/libraryChanged";

const router = Router();

/** The songs a flag marks, each with its artist and album names and what the flag adds. */
async function flaggedSongs<Extra extends object>(
  where: Prisma.TrackWhereInput,
  orderBy: Prisma.TrackOrderByWithRelationInput,
  extra: (track: Track) => Extra,
) {
  const tracks = await prisma.track.findMany({
    where,
    include: { album: { include: { artist: { select: { name: true } } } } },
    orderBy,
  });
  return {
    count: tracks.length,
    tracks: tracks.map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.album.artist.name,
      album: t.album.title,
      ...extra(t),
    })),
  };
}

router.post("/scan", async (req, res) => {
  try {
    // Files left in the old Soulseek/ folder move into Singles/ first (once; a marker file guards it), so the scan
    // sees them where they end up. A caller mid-move waits on the one run. A failure there does not stop the scan.
    try {
      await organizeSingles();
    } catch (err: any) {
      logger.warn(`[Scan] Moving the old Soulseek folder failed, scanning anyway: ${err.message}`);
    }

    const userId = req.user!.id;

    const result = await requestScan({ userId, source: "manual-scan" });

    res.json({
      message: result.queued
        ? "Library scan started"
        : `Library scan already queued or running (${result.reason})`,
      jobId: result.jobId,
      queued: result.queued,
      musicPath: config.music.musicPath,
    });
  } catch (error) {
    logger.error("Scan trigger error:", error);
    res.status(500).json({ error: "Failed to start scan" });
  }
});

router.get("/scan/status/:jobId", async (req, res) => {
  try {
    const job = await scanQueue.getJob(req.params.jobId);

    if (!job) {
      return res.status(404).json({ error: "Job not found" });
    }

    // A job BullMQ holds in no state was removed as it was read: it is gone, as when no job is held.
    const state = await job.getState();
    if (state === "unknown") {
      return res.status(404).json({ error: "Job not found" });
    }
    const progress = job.progress;
    const result = job.returnvalue;

    res.json({
      status: state,
      progress,
      result,
    });
  } catch (error) {
    logger.error("Get scan status error:", error);
    res.status(500).json({ error: "Failed to get job status" });
  }
});

router.post("/organize", (_req, res) => {
  organizeSingles().catch((err) => {
    logger.error("Manual organization failed:", err);
  });
  res.json({ message: "Organization started in background" });
});

// Files every library album again by its songs' own tags (albumRefile.ts), as a job on the scan queue so it never
// runs beside a scan; the outcome goes to the admin's notification tray. One at a time.
router.post("/refile", async (req, res) => {
  try {
    const result = await requestRefile(req.user!.id);
    if (!result.queued) return res.status(409).json({ error: `Albums are already being re-filed (${result.reason})` });
    res.status(202).json({ message: "Re-filing albums by their tags" });
  } catch (error) {
    logger.error("Re-file trigger error:", error);
    res.status(500).json({ error: "Failed to start re-filing albums" });
  }
});

router.get("/corrupt-tracks", async (_req, res) => {
  try {
    res.json(await flaggedSongs({ corrupt: true }, { title: "asc" }, (t) => ({ filePath: t.filePath })));
  } catch (error) {
    logger.error("Get corrupt tracks error:", error);
    res.status(500).json({ error: "Failed to get corrupt tracks" });
  }
});

router.get("/missing-tracks", async (_req, res) => {
  try {
    // Tracks whose file is gone, and since when. The scan flags them rather than
    // deleting them and clears the flag when the file returns, so there is no
    // manual clear.
    res.json(
      await flaggedSongs({ missingSince: { not: null } }, { missingSince: "asc" }, (t) => ({
        missingSince: t.missingSince,
      })),
    );
  } catch (error) {
    logger.error("Get missing tracks error:", error);
    res.status(500).json({ error: "Failed to get missing tracks" });
  }
});

const removalsQuery = z.object({ limit: limitField(100), offset: offsetField });

router.get("/removals", async (req, res) => {
  try {
    // What the reconcile sweep retired, newest first. Rows outlive the tracks they
    // describe; this is the memory of the library that left.
    const query = removalsQuery.safeParse(req.query);
    if (!query.success) return invalidRequest(req, res, query.error);
    const { limit, offset } = query.data;
    const [count, removals] = await Promise.all([
      prisma.removalLog.count(),
      prisma.removalLog.findMany({ orderBy: { removedAt: "desc" }, skip: offset, take: limit }),
    ]);
    res.json({
      count,
      removals: removals.map((r) => ({
        id: r.id,
        filePath: r.filePath,
        title: r.title,
        artistName: r.artistName,
        albumTitle: r.albumTitle,
        reason: r.reason,
        artifacts: r.artifacts,
        removedAt: r.removedAt,
      })),
    });
  } catch (error) {
    logger.error("Get removals error:", error);
    res.status(500).json({ error: "Failed to get removals" });
  }
});

router.delete("/corrupt-tracks", async (_req, res) => {
  try {
    // Clear the corrupt flag only, keeping the track and its stage records; the
    // next scan re-checks the file. The songs play again, so their artists are recounted.
    const albums = await prisma.album.findMany({
      where: { tracks: { some: { corrupt: true } } },
      select: { artistId: true },
    });
    // Asked before the clear: the songs that play again are the corrupt ones whose file is there on a library album.
    const returning = await prisma.track.count({ where: { corrupt: true, missingSince: null, album: { location: "LIBRARY" } } });
    const result = await prisma.track.updateMany({
      where: { corrupt: true },
      data: { corrupt: false },
    });
    for (const artistId of new Set(albums.map((a) => a.artistId))) await updateArtistCounts(artistId);
    // Songs that play again are listed again; Discover's and missing ones still are not.
    if (returning > 0) await markLibraryChangedQuietly("corrupt flags cleared");
    res.json({
      cleared: result.count,
      message: `Cleared the corrupt flag on ${result.count} tracks (rows kept)`,
    });
  } catch (error) {
    logger.error("Clear corrupt tracks error:", error);
    res.status(500).json({ error: "Failed to clear corrupt tracks" });
  }
});

export default router;
