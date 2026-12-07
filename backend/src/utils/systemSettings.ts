import type { SystemSettings } from "@prisma/client";
import { prisma } from "./db";
import { callSettingsListeners, type SystemSettingsChanges, type SystemSettingsField } from "./systemSettingsListeners";
import { decryptOrNull, decryptSettings, ENCRYPTED_FIELDS, encryptSettings, noteUnreadableCredentials, type EncryptedField } from "./encryptedFields";
import { lidarrSelfRepairingFields } from "../services/lidarrWebhookSecret";

// Other processes see a save up to this late, by design: no pub/sub.
const CACHE_TTL_MS = 60 * 1000;

async function buildSettings() {
    const settings = await prisma.systemSettings.findUnique({
        where: { id: "default" },
    });
    if (!settings) return null;
    const resolved = decryptSettings(settings);
    // The admin notices go out in the background: a slow notification store never holds a settings read.
    void noteUnreadableCredentials(resolved, lidarrSelfRepairingFields);
    return resolved;
}

type Settings = Awaited<ReturnType<typeof buildSettings>>;

let cachedSettings: Settings = null;
let cacheExpiry = 0;
// Bumped by every invalidation, so a read that began before one can tell its answer may be out of date.
let generation = 0;

export function invalidateSystemSettingsCache() {
    generation++;
    cachedSettings = null;
    cacheExpiry = 0;
}

/** The queue length limit an operator may set (the schema's default is 10000). */
export const QUEUE_LENGTH = { min: 100, max: 100000, default: 10000 } as const;

/** Soulseek downloads at a time before any settings are stored (the schema default of the setting). */
export const SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT = 4;

/** How many Soulseek downloads run at once: the stored setting, or the default when none is stored. */
export function soulseekConcurrentDownloads(
    settings: { soulseekConcurrentDownloads?: number | null } | null | undefined,
): number {
    return settings?.soulseekConcurrentDownloads ?? SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT;
}

// Saves between their start and the moment they have dropped the cache.
let savesOpen = 0;

// The read in flight, and the generation it began in. Calls that find the cache cold join it, so a burst of
// them reads the row once; a call made after an invalidation does not, because that read may predate the save.
let pending: { began: number; read: Promise<Settings> } | null = null;

function startRead(): Promise<Settings> {
    const started = generation;
    const read = (async () => {
        try {
            const resolved = await buildSettings();
            // An invalidation while the row was being read means the answer may predate a save: it is returned, not
            // kept.
            if (started === generation) {
                cachedSettings = resolved;
                cacheExpiry = resolved ? Date.now() + CACHE_TTL_MS : 0;
            }
            return resolved;
        } finally {
            // Only this read's own slot (one read per generation is ever in flight): a newer read may have replaced it.
            // A failed read leaves nothing to join.
            if (pending?.began === started) pending = null;
        }
    })();
    pending = { began: started, read };
    return read;
}

// Every caller gets a deep copy (the unreadable-fields list and the dates inside are mutable), so no caller can
// change what the next one reads.
export async function getSystemSettings() {
    // While a save is open, its commit may already be in the database with the cache not yet dropped, so nothing
    // here is trusted: no cached copy, no read that began earlier. Each call reads the row itself and keeps nothing.
    if (savesOpen > 0) {
        const fresh = await buildSettings();
        return fresh && structuredClone(fresh);
    }
    if (cachedSettings && cacheExpiry > Date.now()) {
        return structuredClone(cachedSettings);
    }

    const resolved = await (pending && pending.began === generation ? pending.read : startRead());
    return resolved && structuredClone(resolved);
}

// Reads plain (not credential) fields straight from the row, past the cache, for a value another process may have
// just changed and the caller acts on at once: the sign-up gate (closing registration must take effect now, not when
// the cache expires) and the library change marker (a stale one makes a client miss a change). Null before the row
// exists.
export async function readSystemSettingsFresh<F extends Exclude<keyof SystemSettings, EncryptedField>>(
    ...fields: F[]
): Promise<Pick<SystemSettings, F> | null> {
    const select = Object.fromEntries(fields.map((field) => [field, true]));
    return (await prisma.systemSettings.findUnique({ where: { id: "default" }, select })) as Pick<SystemSettings, F> | null;
}

export { onSystemSettingsChange } from "./systemSettingsListeners";
export type { SystemSettingsChanges, SystemSettingsField } from "./systemSettingsListeners";

/** What a stored value means: unset and blank are the same, a credential is its plain text, a date its time. */
function meaning(field: string, stored: unknown): unknown {
    if (field in ENCRYPTED_FIELDS) return decryptOrNull(field as EncryptedField, stored as string | null) ?? null;
    if (stored instanceof Date) return stored.getTime();
    return stored === undefined || stored === "" ? null : stored;
}

/** Time fields that only move forward: a save with an earlier time than the stored one leaves the stored one. */
const NEVER_EARLIER_FIELDS = ["libraryChangedAt"] as const satisfies readonly SystemSettingsField[];

/** The one way system settings are saved: writes the supplied fields (a blank credential is cleared, except an
 * unreadable one; a time that only moves forward keeps the stored one if later), drops the cache, then calls each
 * listener with its changed fields without waiting. Answers the changed fields. The row is read and written under
 * its lock, so concurrent saves each see the other's result. */
export async function saveSystemSettings(changes: SystemSettingsChanges): Promise<SystemSettingsField[]> {
    savesOpen++;
    let changed: SystemSettingsField[];
    try {
        changed = await commitSettings(changes);
    } finally {
        // Dropped even when the save failed: a commit that went through but answered with an error leaves the cache
        // stale.
        invalidateSystemSettingsCache();
        savesOpen--;
    }
    callSettingsListeners(changed);
    return changed;
}

async function commitSettings(changes: SystemSettingsChanges): Promise<SystemSettingsField[]> {
    return prisma.$transaction(async (tx) => {
        // A lock needs a row, and an upsert races another creator into a unique-key error, so the row is inserted
        // first (a no-op when it exists) and then locked. A save that creates it has nothing before it to compare with.
        const created = (await tx.systemSettings.createMany({ data: [{ id: "default" }], skipDuplicates: true })).count > 0;
        await tx.$queryRaw`SELECT id FROM "SystemSettings" WHERE id = 'default' FOR UPDATE`;
        const stored = await tx.systemSettings.findUnique({ where: { id: "default" } });
        const before = created ? null : stored;
        const data = encryptSettings(changes as Record<string, unknown>, before) as SystemSettingsChanges;
        // The later of the stored and the given time, decided under the row lock, so writers at the same moment cannot
        // step it back.
        for (const field of NEVER_EARLIER_FIELDS) {
            const given = data[field];
            const held = before?.[field]; // a row this save created holds its default time, not an earlier marker
            if (given instanceof Date && held && held > given) data[field] = held;
        }
        const after = await tx.systemSettings.update({ where: { id: "default" }, data });

        return (Object.keys(changes) as SystemSettingsField[]).filter(
            (field) => changes[field] !== undefined && meaning(field, before?.[field]) !== meaning(field, after[field]),
        );
    }, { timeout: 15_000 }); // time spent waiting for the lock counts against it
}
