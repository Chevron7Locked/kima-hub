import type { StageName } from "./stageRecords";

/** What a caller logs when a stage record refused its report because the claim it answers was re-issued. */
export function refusedReport(trackId: string, stage: StageName, jobId: string | undefined): string {
    return `${stage} for ${trackId}: refused, claim ${jobId ?? "none"} is no longer the open one; no answer recorded`;
}
