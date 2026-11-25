/**
 * Point Kima at a Lidarr for a test the way the settings page does: the URL
 * and an encrypted key on the settings row, then the service reloads them.
 */
import { prisma } from "../../utils/db";
import { encryptField } from "../../utils/encryption";
import { invalidateSystemSettingsCache } from "../../utils/systemSettings";
import { lidarrService } from "../../services/lidarr";

/** Write the Lidarr fields on the settings row, then make the cache and the Lidarr client read them again. */
async function writeLidarrSettings(data: Record<string, unknown>): Promise<void> {
    await prisma.systemSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
    invalidateSystemSettingsCache();
    lidarrService.reinitialize();
}

export async function useLidarr(url: string, extra: Record<string, unknown> = {}): Promise<void> {
    await writeLidarrSettings({
        lidarrEnabled: true,
        lidarrUrl: url,
        lidarrApiKey: encryptField("recorded-scenario"),
        lidarrQualityProfileId: 3,
        lidarrMetadataProfileId: 1,
        lidarrRemoveJunk: true,
        ...extra,
    });
}

// Leaves Kima with no Lidarr, whatever an earlier file on this worker left on the settings row (a worker's database is
// shared by the files it runs in turn). A test that sets up no Lidarr but runs code asking whether one is configured
// must say so, or its result depends on file order.
export async function useNoLidarr(): Promise<void> {
    await writeLidarrSettings({ lidarrEnabled: false, lidarrUrl: null, lidarrApiKey: null });
}
