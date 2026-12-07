/**
 * Connects the download-job module to the modules that own jobs, and the download manager to its Soulseek fallback. A
 * Discover batch is told through `checkBatchCompletion`, a playlist import through `checkImportCompletion`; an album
 * Lidarr gave up on goes to `soulseekFollowsLidarr` and `carryOnFromLidarr` (a week's, under the week's stop).
 * Neither the job module nor the download manager imports these, so none forms an import cycle. Called once at
 * start, before any job can settle; a test that settles a job of an owner, or reaches the fallback, calls it too.
 * Each reads the module's export when it runs, so a test's spy or mock on it is what runs.
 */

import { onOwnerSettled } from "./jobs";
import { discoverWeeklyService } from "../discoverWeekly";
import { playlistImportService } from "../playlistImport";
import { acquisitionService } from "../acquisitionService";
import { simpleDownloadManager } from "../simpleDownloadManager";

export function connectJobOwners(): void {
    onOwnerSettled("discoverBatch", (batchId) => discoverWeeklyService.checkBatchCompletion(batchId));
    onOwnerSettled("import", (importId) => playlistImportService.checkImportCompletion(importId));
    simpleDownloadManager.onLidarrGaveUp({
        soulseekFollows: () => acquisitionService.soulseekFollowsLidarr(),
        carryOn: (job, lidarr) =>
            job.discoveryBatchId
                ? discoverWeeklyService.carryOnWeekAlbum({ ...job, discoveryBatchId: job.discoveryBatchId }, lidarr)
                : acquisitionService.carryOnFromLidarr(job, lidarr),
    });
}
