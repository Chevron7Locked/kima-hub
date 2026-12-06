import { Router, type Request, type Response } from "express";
import path from "path";
import fs from "fs";
import axios from "axios";
import { logger } from "../utils/logger";
import { mayAcquire } from "../utils/acquirePermission";
import { prisma } from "../utils/db";
import { redisClient } from "../utils/redis";
import { z } from "zod";
import { QUEUE_LENGTH, getSystemSettings, saveSystemSettings } from "../utils/systemSettings";
import {
    getGpuStatus,
    setGpuToggles,
    gpuSupported,
} from "../services/gpuRuntime";
import { configureLidarrWebhook } from "../services/lidarrWebhookSetup";
import { config, musicFolderProblem, musicPathFixedByEnv, useMusicFolder } from "../config";
import { createLidarrClient, isNotLidarrsReply } from "../services/lidarrClient";
import { invalidRequest, refuseRequest, safeError } from "../utils/errors";

const router = Router();

// Any signed-in user: the server's public address, and whether this user may start downloads.
router.get("/public-config", async (req, res) => {
  try {
    const settings = await getSystemSettings();
    // Members need this to know whether to offer download buttons; the
    // server enforces the same rule regardless of what the UI shows.
    res.json({ publicUrl: settings?.publicUrl || "", canAcquire: await mayAcquire(req.user!) });
  } catch (error) {
    logger.error("Get public config error:", error);
    res.status(500).json({ error: "Failed to get server config" });
  }
});

const systemSettingsSchema = z.object({
  // Download Services
  lidarrEnabled: z.boolean().optional(),
  allowMemberAcquire: z.boolean().optional(),
  lidarrUrl: z.string().optional(),
  lidarrApiKey: z.string().nullable().optional(),
  lidarrWebhookSecret: z.string().nullable().optional(),
  lidarrQualityProfileId: z.number().int().positive().nullable().optional(),
  lidarrMetadataProfileId: z.number().int().positive().nullable().optional(),
  lidarrRemoveJunk: z.boolean().optional(),

  fanartEnabled: z.boolean().optional(),
  fanartApiKey: z.string().nullable().optional(),
  acoustidApiKey: z.string().nullable().optional(),

  // Media Services
  audiobookshelfEnabled: z.boolean().optional(),
  audiobookshelfUrl: z.string().optional(),
  audiobookshelfApiKey: z.string().nullable().optional(),

  // Soulseek (direct connection via vendored soulseek-ts)
  soulseekUsername: z.string().nullable().optional(),
  soulseekPassword: z.string().nullable().optional(),
  soulseekEnabled: z.boolean().nullable().optional(),
  soulseekDownloadPath: z.string().nullable().optional(),

  // Soulseek backend: "p2p" = built-in client (needs the credentials above),
  // "slskd" = route via a slskd REST instance (which holds its own account).
  soulseekMode: z.enum(["p2p", "slskd"]).nullable().optional(),
  // Pin to an http(s) URL so a file:// or scheme-less internal address can't be
  // saved (admin-only, but slskd-client.ts trusts this value for the request).
  slskdUrl: z
    .union([
      z
        .string()
        .url()
        .refine((u) => /^https?:\/\//i.test(u), {
          message: "slskdUrl must start with http:// or https://",
        }),
      z.literal(""),
    ])
    .nullable()
    .optional(),
  slskdApiKey: z.string().nullable().optional(),

  // Storage Paths
  musicPath: z.string().optional(),

  // Feature Flags
  autoSync: z.boolean().optional(),

  // Advanced Settings
  transcodeCacheMaxGb: z.number().optional(),
  maxQueueLength: z.number().int().min(QUEUE_LENGTH.min).max(QUEUE_LENGTH.max).optional(),
  soulseekConcurrentDownloads: z.number().min(1).max(10).optional(),

  // Download Preferences
  downloadSource: z.enum(["soulseek", "lidarr"]).optional(),
  primaryFailureFallback: z.enum(["none", "lidarr", "soulseek"]).optional(),

  // Server
  publicUrl: z.union([z.string().url(), z.literal("")]).optional(),
  registrationOpen: z.boolean().optional(),
  updateChecksEnabled: z.boolean().optional(),
  podcastChartCountry: z.string().trim().toLowerCase().regex(/^[a-z]{2}$/).optional(),
});

/** Whether the library's songs are in `folder`: yes with no songs yet, or when most of a sample's files are there. */
async function libraryFoundIn(folder: string): Promise<boolean> {
  const sample = await prisma.track.findMany({
    where: { missingSince: null },
    select: { filePath: true },
    orderBy: { id: "asc" },
    take: 50,
  });
  const found = sample.filter((t) => fs.existsSync(path.join(folder, t.filePath))).length;
  return found * 2 > sample.length || sample.length === 0;
}

// GET /system-settings
router.get("/", async (_req, res) => {
  try {
    // A new server's row takes the schema's defaults (saving no fields creates it).
    let settings = await getSystemSettings();
    if (!settings) {
      await saveSystemSettings({});
      settings = await getSystemSettings();
    }
    if (!settings) throw new Error("the settings row could not be created");

    // Credentials arrive decrypted (null when unset or unreadable); the page is not told which fields are unreadable.
    const { unreadableFields: _unreadable, ...resolved } = settings;

    // The folder actually in use, which MUSIC_PATH can fix whatever the row says.
    res.json({ ...resolved, musicPath: config.music.musicPath, musicPathFixedByEnv: musicPathFixedByEnv() });
  } catch (error) {
    logger.error("Get system settings error:", error);
    res.status(500).json({ error: "Failed to get system settings" });
  }
});

// POST /system-settings
router.post("/", async (req, res) => {
  try {
    const data = systemSettingsSchema.parse(req.body);

    // One music folder for scans and downloads alike; a new one is checked, then used at once.
    // Only a changed folder is checked: every save sends it back, and one in use that is briefly missing (a disk not
    // mounted yet) must not block saving anything else.
    if (data.musicPath !== undefined) {
      const folder = path.resolve(data.musicPath.trim());
      if (folder === path.resolve(config.music.musicPath)) {
        delete data.musicPath;
      } else if (musicPathFixedByEnv()) {
        return res.status(400).json({
          error: `The music folder is set by the server's MUSIC_PATH (${config.music.musicPath}) and cannot be changed here`,
        });
      } else {
        const problem = musicFolderProblem(folder);
        if (problem) return res.status(400).json({ error: problem });
        // Scans drop songs they keep not finding, so a folder without the library would empty it.
        if (!(await libraryFoundIn(folder))) {
          return res.status(400).json({
            error: `None of the library's songs are in ${folder}; move the music there first`,
          });
        }
        data.musicPath = folder;
      }
    }

    // Modules that hold settings (Lidarr, Audiobookshelf, fanart, Soulseek, the feature list) reload what changed.
    const changed = await saveSystemSettings(data);
    if (data.musicPath !== undefined) useMusicFolder(data.musicPath);

    // While Audiobookshelf is off, no listening progress is kept: every save clears it, so a clear that failed is
    // retried by the next save. The save is done either way, so a failure to clear is told in the answer, not turned
    // into a failed save.
    let progressCleared = true;
    if (!(await getSystemSettings())?.audiobookshelfEnabled) {
      try {
        const deletedProgress = await prisma.audiobookProgress.deleteMany({});
        logger.debug(`[SYSTEM SETTINGS] Audiobookshelf off: deleted ${deletedProgress.count} progress entries`);
      } catch (clearError) {
        logger.error("Failed to clear audiobook progress:", clearError);
        progressCleared = false;
      }
    }

    // The webhook is set up only when Lidarr's on-switch, address or key changed, from what is now saved.
    const lidarrChanged = changed.some((f) => f === "lidarrEnabled" || f === "lidarrUrl" || f === "lidarrApiKey");
    const saved = lidarrChanged ? await getSystemSettings() : null;
    if (saved?.lidarrEnabled && saved.lidarrUrl && saved.lidarrApiKey) {
      try {
        await configureLidarrWebhook(saved.lidarrUrl, saved.lidarrApiKey);
      } catch (webhookError: any) {
        logger.error("Failed to configure the Lidarr webhook:", webhookError.message);
        if (webhookError.response?.data) {
          logger.error("   Lidarr said:", JSON.stringify(webhookError.response.data));
        }
      }
    }

    res.json(progressCleared ? { success: true } : { success: true, audiobookProgressCleared: false });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return invalidRequest(req, res, error);
    }
    logger.error("Update system settings error:", error);
    res.status(500).json({ error: "Failed to update system settings" });
  }
});

const connectionTestBody = z.object({ url: z.string().min(1), apiKey: z.string().min(1) });
const fanartTestBody = z.object({ fanartApiKey: z.string().min(1) });
const optionalText = z.string().nullish();
const soulseekTestBody = z.object({
  username: optionalText,
  password: optionalText,
  mode: optionalText,
  slskdUrl: optionalText,
  slskdApiKey: optionalText,
});

/** The `url` and `apiKey` a connection test is given. Replies 400 and gives null when either is missing or not text. */
function connectionTestInput(req: Request, res: Response): { url: string; apiKey: string } | null {
  const body = connectionTestBody.safeParse(req.body);
  if (body.success) return body.data;
  invalidRequest(req, res, body.error, "URL and API key are required");
  return null;
}

// An address that answers without Lidarr's marks (not Lidarr, or a refused key) is a 502 that says so.
function lidarrCallFailed(res: Response, context: string, error: unknown) {
  if (isNotLidarrsReply(error)) res.status(502).json({ error: error.message });
  else safeError(res, context, error);
}

// POST /system-settings/test-lidarr
router.post("/test-lidarr", async (req, res) => {
  try {
    const input = connectionTestInput(req, res);
    if (!input) return;
    const { url, apiKey } = input;
    // The host and port only: a typed address can carry `user:pass@` or a key in its query.
    const host = URL.canParse(url) ? new URL(url).host : null;
    if (host) logger.debug("[Lidarr Test] Testing connection to:", host);

    const response = await createLidarrClient(url, apiKey, 10_000).get("/api/v1/system/status");

    logger.debug(
      "[Lidarr Test] Connection successful, version:",
      response.data.version,
    );

    res.json({
      success: true,
      message: "Lidarr connection successful",
      version: response.data.version,
    });
  } catch (error) {
    lidarrCallFailed(res, "Lidarr connection test", error);
  }
});

// POST /system-settings/lidarr-profiles
router.post("/lidarr-profiles", async (req, res) => {
  try {
    const input = connectionTestInput(req, res);
    if (!input) return;
    const { url, apiKey } = input;

    const lidarr = createLidarrClient(url, apiKey, 10_000);
    const [qualityRes, metadataRes] = await Promise.all([
      lidarr.get("/api/v1/qualityprofile"),
      lidarr.get("/api/v1/metadataprofile"),
    ]);

    res.json({
      qualityProfiles: (qualityRes.data || []).map((p: any) => ({ id: p.id, name: p.name })),
      metadataProfiles: (metadataRes.data || []).map((p: any) => ({ id: p.id, name: p.name })),
    });
  } catch (error) {
    lidarrCallFailed(res, "Lidarr profile fetch", error);
  }
});

// Test Fanart.tv connection
router.post("/test-fanart", async (req, res) => {
  try {
    const body = fanartTestBody.safeParse(req.body);
    if (!body.success) return invalidRequest(req, res, body.error, "API key is required");
    const { fanartApiKey } = body.data;

    // Test with a known artist (The Beatles MBID)
    const testMbid = "b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d";

    await axios.get(
      `https://webservice.fanart.tv/v3/music/${testMbid}`,
      {
        params: { api_key: fanartApiKey },
        timeout: 5000,
      },
    );

    // If we get here, the API key is valid
    res.json({
      success: true,
      message: "Fanart.tv connection successful",
    });
  } catch (error) {
    safeError(res, "Fanart.tv connection test", error);
  }
});

// Test Audiobookshelf connection
router.post("/test-audiobookshelf", async (req, res) => {
  try {
    const input = connectionTestInput(req, res);
    if (!input) return;
    const { url, apiKey } = input;

    const response = await axios.get(`${url}/api/libraries`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      timeout: 5000,
    });

    res.json({
      success: true,
      message: "Audiobookshelf connection successful",
      libraries: response.data.libraries?.length || 0,
    });
  } catch (error) {
    safeError(res, "Audiobookshelf connection test", error);
  }
});

// Test Soulseek connection (direct via vendored soulseek-ts)
router.post("/test-soulseek", async (req, res) => {
  try {
    const body = soulseekTestBody.safeParse(req.body);
    if (!body.success) return invalidRequest(req, res, body.error);
    const { username, password, mode, slskdUrl, slskdApiKey } = body.data;

    // Test the backend the user is actually configuring, not the env default.
    const { resolveSlskClient } = await import("../lib/soulseek/client");
    const resolvedMode = mode || (slskdUrl ? "slskd" : "p2p");

    if (resolvedMode === "slskd") {
      // slskd holds its own Soulseek account, so no Kima username/password is
      // needed — just verify the slskd instance is reachable and logged in.
      const { configureSlskd, peekSlskdConfig } = await import(
        "../lib/soulseek/slskd-client"
      );
      const previous = peekSlskdConfig();
      try {
        if (slskdUrl) configureSlskd({ url: slskdUrl, apiKey: slskdApiKey });
        logger.debug(
          `[SOULSEEK-TEST] Testing slskd reachability at "${slskdUrl || previous.url}"...`,
        );
        const ClientImpl = resolveSlskClient("slskd");
        const testClient = new ClientImpl();
        // The slskd adapter ignores credentials; login() probes GET
        // /api/v0/application to confirm reachability + Soulseek login.
        await testClient.login("", "");
        testClient.destroy();
        res.json({
          success: true,
          message: `Connected to slskd${slskdUrl ? ` at ${slskdUrl}` : ""}`,
          isConnected: true,
        });
      } catch (connectError) {
        safeError(res, "slskd connection test", connectError, 502);
      } finally {
        // Restore the live config so a candidate URL never leaks into the
        // running client.
        configureSlskd({ url: previous.url, apiKey: previous.apiKey });
      }
      return;
    }

    // P2P mode: Kima logs in with the user's own Soulseek credentials.
    if (!username || !password) {
      return refuseRequest(req, res, "username and password required", "Soulseek username and password are required");
    }

    logger.debug(`[SOULSEEK-TEST] Testing connection as "${username}"...`);

    try {
      const ClientImpl = resolveSlskClient("p2p");
      const testClient = new ClientImpl();

      await testClient.login(username, password);
      logger.debug(`[SOULSEEK-TEST] Connected successfully`);
      testClient.destroy();

      res.json({
        success: true,
        message: `Connected to Soulseek as "${username}"`,
        soulseekUsername: username,
        isConnected: true,
      });
    } catch (connectError) {
      safeError(res, "Soulseek connection test", connectError, 502);
    }
  } catch (error) {
    safeError(res, "Soulseek connection test", error);
  }
});

// Redis prefixes "Clear Caches" must never delete: queues, sessions, the
// enrichment control plane, locks and SSE tickets. A denylist, so caches added
// later are cleared without being listed.
const PROTECTED_KEY_PREFIXES = [
  "bull:",
  "sess:",
  "audio:",
  "clap:",
  "enrichment",
  "lock:",
  "sse:",
];

// Clear all rebuildable caches (never queue, session, or control-plane state)
router.post("/clear-caches", async (_req, res) => {
  try {
    // SCAN with the ioredis signature: positional MATCH/COUNT args, and an
    // [nextCursor, keys] array result; the cursor is a string, "0" terminates.
    const keysToDelete: string[] = [];
    let cursor = "0";
    do {
      const [next, keys] = await redisClient.scan(
        cursor,
        "MATCH",
        "*",
        "COUNT",
        500,
      );
      cursor = next;
      for (const key of keys) {
        if (!PROTECTED_KEY_PREFIXES.some((p) => key.startsWith(p))) {
          keysToDelete.push(key);
        }
      }
    } while (cursor !== "0");

    if (keysToDelete.length > 0) {
      // Delete in chunks so a large cache doesn't build one oversized command.
      for (let i = 0; i < keysToDelete.length; i += 500) {
        await redisClient.del(...keysToDelete.slice(i, i + 500));
      }
      logger.debug(
        `[CACHE] Cleared ${keysToDelete.length} cache entries`,
      );

      res.json({
        success: true,
        message: `Cleared ${keysToDelete.length} cache entries`,
        clearedKeys: keysToDelete.length,
      });
    } else {
      res.json({
        success: true,
        message: "No cache entries to clear",
        clearedKeys: 0,
      });
    }
  } catch (error) {
    safeError(res, "Clear caches", error);
  }
});

const gpuToggleSchema = z
  .object({ enabled: z.boolean().optional(), analysis: z.boolean().optional() })
  .refine((body) => body.enabled !== undefined || body.analysis !== undefined);

// GET /system-settings/gpu — the GPU runtime's measured install state
router.get("/gpu", async (_req, res) => {
  try {
    res.json(await getGpuStatus());
  } catch (error) {
    safeError(res, "Get GPU status", error);
  }
});

// POST /system-settings/gpu: the two switches, `enabled` (sound vectors) and `analysis` (audio analysis),
// set through setGpuToggles like the release window's GPU choice.
router.post("/gpu", async (req, res) => {
  try {
    const { enabled, analysis } = gpuToggleSchema.parse(req.body);
    if ((enabled || analysis) && !gpuSupported()) {
      return res.status(400).json({ error: "GPU acceleration is only available on linux/x86_64 hosts" });
    }
    res.json(await setGpuToggles({ soundVectors: enabled, analysis }));
  } catch (error) {
    if (error instanceof z.ZodError) {
      return invalidRequest(req, res, error);
    }
    safeError(res, "Set GPU toggle", error);
  }
});

export default router;
