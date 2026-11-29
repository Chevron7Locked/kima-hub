import { Router } from "express";
import { logger } from "../utils/logger";
import { z } from "zod";
import { invalidRequest } from "../utils/errors";
import { cleanDeviceName, createApiKey, listApiKeys, revokeApiKey } from "../services/users/apiKeyStore";

const router = Router();

const createKeySchema = z.object({
    deviceName: z.string().refine((name) => name.trim().length > 0, "a device name that is not blank"),
});

router.post("/", async (req, res) => {
    try {
        const parsed = createKeySchema.safeParse(req.body);
        if (!parsed.success) return invalidRequest(req, res, parsed.error);
        const { deviceName } = parsed.data;

        const userId = req.user!.id;

        // The plaintext key is returned once, in the response below, and is
        // never stored -- the row keeps only a SHA-256 digest. createApiKey owns
        // both halves so the hashing cannot be forgotten at a call site.
        const name = cleanDeviceName(deviceName);
        const apiKey = await createApiKey(userId, name);

        logger.debug(`API key created for user ${userId}: ${name}`);

        res.status(201).json({
            apiKey: apiKey.key,
            name: apiKey.name,
            createdAt: apiKey.createdAt,
            message:
                "API key created successfully. Save this key - you won't see it again!",
        });
    } catch (error) {
        logger.error("Create API key error:", error);
        res.status(500).json({ error: "Failed to create API key" });
    }
});

router.get("/", async (req, res) => {
    try {
        const userId = req.user!.id;

        res.json({ apiKeys: await listApiKeys(userId) });
    } catch (error) {
        logger.error("List API keys error:", error);
        res.status(500).json({ error: "Failed to list API keys" });
    }
});

router.delete("/:id", async (req, res) => {
    try {
        const userId = req.user!.id;
        const keyId = req.params.id;

        if (!(await revokeApiKey(userId, keyId))) {
            return res
                .status(404)
                .json({ error: "API key not found or already deleted" });
        }

        logger.debug(`API key ${keyId} revoked by user ${userId}`);

        res.json({ message: "API key revoked successfully" });
    } catch (error) {
        logger.error("Delete API key error:", error);
        res.status(500).json({ error: "Failed to revoke API key" });
    }
});

export default router;
