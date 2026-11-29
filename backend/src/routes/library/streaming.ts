import { Router, Request, Response } from "express";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { z } from "zod";
import { invalidRequest, isFileGone } from "../../utils/errors";
import { config } from "../../config";
import { getAudioStreamingService, isQuality, type Quality } from "../../services/audioStreaming";
import { resolveWithinMusicRoot } from "./trackPath";
import path from "path";
import type { Track } from "@prisma/client";


type StreamableTrack = { id: string; filePath: string; fileModified: Date; bitrate: number | null };

/** The tier a request is served at: the one it names, else the person's saved one, else the original (no transcode, to
 * match the schema default and avoid a pointless first-play transcode). A saved value that is no tier (the column is
 * free text) is the original too. */
function tierFor(asked: Quality | undefined, saved: string | null | undefined): Quality {
  if (asked) return asked;
  return isQuality(saved) ? saved : "original";
}

// Shared by the primary quality attempt and the FFMPEG_NOT_FOUND fallback:
// resolves the track's on-disk path (rejecting any escape from the music
// root) and streams it at the given quality.
async function resolveAndStream(
  track: StreamableTrack,
  quality: Quality,
  req: Request,
  res: Response,
): Promise<void> {
  const absolutePath = resolveWithinMusicRoot(track.filePath);
  if (!absolutePath) {
    logger.warn(`[STREAM] Rejected out-of-root path for track ${track.id}`);
    res.status(404).json({ error: "Track not available" });
    return;
  }

  const streamingService = getAudioStreamingService(
    config.music.transcodeCachePath,
    config.music.transcodeCacheMaxGb,
  );

  logger.debug(
    `[STREAM] Using native file: ${track.filePath} (${quality})`,
  );

  const { filePath, mimeType } = await streamingService.getStreamFilePath(
    track.id,
    quality,
    track.fileModified,
    absolutePath,
    0,
    { storedKbps: track.bitrate },
  );

  logger.debug(`[STREAM] Sending file: ${filePath}, mimeType: ${mimeType}`);

  await streamingService.streamFileWithRangeSupport(req, res, filePath, mimeType);

  logger.debug(`[STREAM] File sent successfully: ${path.basename(filePath)}`);
}

const streamQuery = z.object({
  quality: z.custom<Quality>(isQuality, "must be original, high, medium or low").optional(),
});

/**
 * What both routes start from: the pinned quality checked, the person known, the track and (when no quality was pinned)
 * the saved tier fetched together. Answers the refusal itself and returns null when the request goes no further.
 */
async function trackAndTier(
  req: Request,
  res: Response,
): Promise<{ track: Track; quality?: Quality; requestedQuality: Quality } | null> {
  const parsed = streamQuery.safeParse(req.query);
  if (!parsed.success) {
    invalidRequest(req, res, parsed.error);
    return null;
  }
  const { quality } = parsed.data;
  const userId = req.user?.id;

  if (!userId) {
    logger.debug("[STREAM] No userId in session - unauthorized");
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }

  // Independent lookups: one round-trip, not two, before the first byte.
  const [track, settings] = await Promise.all([
    prisma.track.findUnique({ where: { id: req.params.id } }),
    quality
      ? Promise.resolve(null)
      : prisma.userSettings.findUnique({ where: { userId } }),
  ]);

  if (!track) {
    logger.debug("[STREAM] Track not found");
    res.status(404).json({ error: "Track not found" });
    return null;
  }

  return { track, quality, requestedQuality: tierFor(quality, settings?.playbackQuality) };
}

const router = Router();

router.get("/tracks/:id/stream", async (req, res) => {
  try {
    logger.debug("[STREAM] Request received for track:", req.params.id);
    const found = await trackAndTier(req, res);
    if (!found) return;
    const { track, quality, requestedQuality } = found;

    // The scan never deletes a vanished file's row -- it flags it. The flag,
    // not the failed open, is what answers a stream request: a clear
    // not-found instead of a generic 500.
    if (track.missingSince) {
      logger.debug(
        `[STREAM] Track ${track.id} is missing from disk (since ${track.missingSince.toISOString()})`,
      );
      return res.status(404).json({ error: "Track not available" });
    }

    // A file that could not be read would only stall the player. A Discover song still plays: the Discover page
    // plays through this route (the playable-song rule's first exception).
    if (track.corrupt) {
      logger.debug(`[STREAM] Track ${track.id} could not be read`);
      return res.status(404).json({ error: "Track not available" });
    }

    // Streaming bytes is not listening: plays are recorded through POST /plays and
    // Subsonic's scrobble.view, judged in services/playRecording.ts.

    const ext = track.filePath
      ? path.extname(track.filePath).toLowerCase()
      : "";
    logger.debug(
      `[STREAM] Quality: requested=${
        quality || "default"
      }, using=${requestedQuality}, format=${ext}`,
    );

    if (track.filePath && track.fileModified) {
      const streamableTrack: StreamableTrack = {
        id: track.id,
        filePath: track.filePath,
        fileModified: track.fileModified,
        bitrate: track.bitrate,
      };

      try {
        await resolveAndStream(streamableTrack, requestedQuality, req, res);
        return;
      } catch (err: any) {
        if (
          err.code === "FFMPEG_NOT_FOUND" &&
          requestedQuality !== "original"
        ) {
          logger.warn(
            `[STREAM] FFmpeg not available, falling back to original quality`,
          );
          await resolveAndStream(streamableTrack, "original", req, res);
          return;
        }
        throw err;
      }
    }

    logger.debug("[STREAM] Track has no file path - unavailable");
    return res.status(404).json({ error: "Track not available" });
  } catch (error) {
    // The file went between the last scan and this request; the next scan flags it.
    if (isFileGone(error)) {
      return res.status(404).json({ error: "Track not available" });
    }
    logger.error("Stream track error:", error);
    res.status(500).json({ error: "Failed to stream track" });
  }
});

router.post("/tracks/:id/prewarm", async (req, res) => {
  try {
    const found = await trackAndTier(req, res);
    if (!found) return;
    const { track, requestedQuality } = found;

    if (!track.filePath || !track.fileModified || track.missingSince || track.corrupt) {
      return res.status(202).json({ ok: true });
    }

    const absolutePath = resolveWithinMusicRoot(track.filePath);
    if (!absolutePath) {
      logger.warn(`[STREAM] Rejected out-of-root path for track ${track.id}`);
      return res.status(202).json({ ok: true });
    }

    const streamingService = getAudioStreamingService(
      config.music.transcodeCachePath,
      config.music.transcodeCacheMaxGb,
    );

    // Fire-and-forget at low priority so on-demand streams always preempt.
    void streamingService.getStreamFilePath(
      track.id,
      requestedQuality,
      track.fileModified,
      absolutePath,
      -1,
      { storedKbps: track.bitrate },
    ).catch((error) => {
      // Nobody waits on a prewarm; the stream that follows does its own work and reports its own failure.
      logger.debug(`[STREAM] Prewarm of track ${track.id} failed:`, error);
    });

    return res.status(202).json({ ok: true });
  } catch (error) {
    logger.error("Prewarm track error:", error);
    res.status(500).json({ error: "Failed to prewarm track" });
  }
});

export default router;
