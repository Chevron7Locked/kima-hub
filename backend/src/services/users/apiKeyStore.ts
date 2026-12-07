/**
 * API keys: minting, listing, revoking and resolving them. The settings screen
 * (routes/apiKeys.ts) calls a row a key; the TV/mobile pairing flow
 * (routes/deviceLink.ts) calls the same row a device.
 */

import crypto from "crypto";

import { prisma } from "../../utils/db";
import { decrypt, encrypt } from "../../utils/encryption";
import { logger } from "../../utils/logger";

/** Fields read for an existing key. `keyEncrypted` only decides `tokenLogin`; it is never handed back. */
const LISTED_FIELDS = {
    id: true,
    name: true,
    lastUsed: true,
    createdAt: true,
    keyEncrypted: true,
    keyHash: true,
} as const;

/**
 * The key inside an encrypted copy, or null when there is no copy or this server's encryption key cannot read it.
 * A copy counts only when it hashes to the key's own hash: a wrong encryption key can decrypt to some other text.
 */
function readCopy({ keyEncrypted, keyHash }: { keyEncrypted: string | null; keyHash: string }): string | null {
    if (!keyEncrypted) return null;
    let key: string;
    try {
        key = decrypt(keyEncrypted);
    } catch {
        return null;
    }
    return key && hashApiKey(key) === keyHash ? key : null;
}

const MAX_DEVICE_NAME = 100;

/**
 * The name a key is stored and logged under, for both ways a device gets one (the key form and the device-link
 * code): trimmed, at most 100 characters, and "Mobile Device" when nothing readable was sent.
 */
export function cleanDeviceName(raw: unknown): string {
    const name = typeof raw === "string" ? raw.trim().slice(0, MAX_DEVICE_NAME).trim() : "";
    return name || "Mobile Device";
}

/** 32 bytes, hex-encoded: 64 characters, 256 bits of entropy. */
function generateApiKeyValue(): string {
    return crypto.randomBytes(32).toString("hex");
}

/**
 * SHA-256, deterministic and unsalted: a 256-bit server-generated token has no dictionary to defend against, and every
 * request needs an indexed lookup. Must match the pgcrypto digest() used by the apikey_hash_at_rest migration.
 */
export function hashApiKey(key: string): string {
    return crypto.createHash("sha256").update(key).digest("hex");
}

/** A newly minted key; `key` is the plaintext, returned once and never stored. */
export interface CreatedApiKey {
    id: string;
    userId: string;
    name: string;
    lastUsed: Date;
    createdAt: Date;
    key: string;
}

// Mints a key for a user. Stored as its hash, which every lookup by key uses, and as a copy encrypted with the settings
// encryption key, which only Subsonic token login (`t = md5(key + s)`) reads: the server must hold the key to recompute
// that. The plaintext is never stored. The copy is kept on purpose: a leaked database or backup still gives no working
// key without SETTINGS_ENCRYPTION_KEY.
export async function createApiKey(userId: string, name: string): Promise<CreatedApiKey> {
    const key = generateApiKeyValue();
    const row = await prisma.apiKey.create({
        data: {
            userId,
            name,
            keyHash: hashApiKey(key),
            keyEncrypted: encrypt(key),
        },
    });
    return { id: row.id, userId: row.userId, name: row.name, lastUsed: row.lastUsed, createdAt: row.createdAt, key };
}

/**
 * A user's keys without the secret: newest first for the settings screen, most recently used first for linked devices.
 * `tokenLogin` says whether Subsonic token login can use the key: its copy is present and readable with the current
 * encryption key. Keys made before the copy existed, and unreadable credentials, are false and left as they are.
 */
export async function listApiKeys(userId: string, orderBy: "createdAt" | "lastUsed" = "createdAt") {
    const rows = await prisma.apiKey.findMany({
        where: { userId },
        select: LISTED_FIELDS,
        orderBy: { [orderBy]: "desc" },
    });
    return rows.map(({ keyEncrypted, keyHash, ...shown }) => ({
        ...shown,
        tokenLogin: readCopy({ keyEncrypted, keyHash }) !== null,
    }));
}

/** Deletes the key only if the caller owns it; false when there was nothing of theirs to delete. */
export async function revokeApiKey(userId: string, keyId: string): Promise<boolean> {
    const deleted = await prisma.apiKey.deleteMany({ where: { id: keyId, userId } });
    return deleted.count > 0;
}

const TOUCH_INTERVAL_MS = 60_000;
const touchedAt = new Map<string, number>();

/** Last-used is shown on a settings screen, so minute granularity is enough and keeps a write off every request. */
function touchApiKey(apiKeyId: string): void {
    const last = touchedAt.get(apiKeyId) ?? 0;
    if (Date.now() - last < TOUCH_INTERVAL_MS) return;
    touchedAt.set(apiKeyId, Date.now());
    prisma.apiKey
        .update({ where: { id: apiKeyId }, data: { lastUsed: new Date() } })
        .catch(() => {});
}

/** The user a plaintext key belongs to, or null; a hit records the key as used. */
export async function findApiKeyUser(
    key: string,
): Promise<{ id: string; username: string; role: string } | null> {
    const row = await prisma.apiKey.findUnique({
        where: { keyHash: hashApiKey(key) },
        select: { id: true, user: { select: { id: true, username: true, role: true } } },
    });
    if (!row) return null;
    touchApiKey(row.id);
    return row.user;
}

/** Keys whose unreadable copy has been logged, so a client retrying every few seconds does not flood the log. */
const reportedUnreadable = new Set<string>();

/** A key whose copy this server can read, as held for one token check. */
export interface TokenLoginKey {
    id: string;
    key: string;
}

/**
 * This person's keys that Subsonic token login could match, or null when there is none: keys made before the copy
 * existed, and keys whose copy this server cannot read, never match. An unreadable copy is an unreadable credential:
 * never rewritten or cleared, and logged once without its value.
 */
export async function tokenLoginKeys(userId: string): Promise<TokenLoginKey[] | null> {
    const rows = await prisma.apiKey.findMany({
        where: { userId, keyEncrypted: { not: null } },
        select: { id: true, keyEncrypted: true, keyHash: true },
    });

    const readable: TokenLoginKey[] = [];
    for (const row of rows) {
        const key = readCopy(row);
        if (key !== null) {
            readable.push({ id: row.id, key });
        } else if (row.keyEncrypted && !reportedUnreadable.has(row.id)) {
            reportedUnreadable.add(row.id);
            logger.warn(`[Subsonic] App key ${row.id} has a copy this server's encryption key cannot read; skipped for token login`);
        }
    }
    return readable.length > 0 ? readable : null;
}

// Whether `token` is `md5(key + salt)` for one of `keys`, read by `tokenLoginKeys`. A match records the key as used.
export function matchesAppKeyToken(keys: TokenLoginKey[], token: string, salt: string): boolean {
    // md5 is 32 hex characters; anything else cannot match, and the length check keeps the compare below constant-time.
    if (!/^[0-9a-f]{32}$/i.test(token)) return false;
    const wanted = Buffer.from(token, "hex");

    let matched: string | null = null;
    for (const { id, key } of keys) {
        const expected = crypto.createHash("md5").update(key + salt).digest();
        // Every readable copy is compared, so the time taken does not say which key matched.
        if (crypto.timingSafeEqual(expected, wanted) && matched === null) matched = id;
    }

    if (matched === null) return false;
    touchApiKey(matched);
    return true;
}
