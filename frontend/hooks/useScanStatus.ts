"use client";

import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

type ScanStatus = {
    status: string;
    progress: number;
    jobId: string;
    result?: { tracksAdded: number; tracksUpdated: number; tracksMissing: number };
    error?: string;
};

export const scanEnded = (status?: string) => status === "completed" || status === "failed";

/**
 * The status of one library scan job: SSE events fill the `["scan-status", jobId]` cache, and a 2 s read backs them
 * up until the scan ends. A job the server no longer knows (404) has ended, so it reads completed; six failed reads
 * in a row end it as failed and stop the polling, so nothing waits on a server that is not answering.
 */
export function useScanStatus(jobId: string | null) {
    const query = useQuery<ScanStatus>({
        queryKey: ["scan-status", jobId],
        queryFn: async () => {
            try {
                return { ...(await api.getScanStatus(jobId!)), jobId: jobId! };
            } catch (error) {
                if ((error as { status?: number }).status === 404) return { status: "completed", progress: 100, jobId: jobId! };
                throw error;
            }
        },
        retry: 5,
        retryDelay: 2000,
        enabled: !!jobId,
        refetchInterval: (q) => (scanEnded(q.state.data?.status) || q.state.status === "error" ? false : 2000),
    });

    const unreadable = query.isError && !scanEnded(query.data?.status);
    const data: ScanStatus | undefined = unreadable
        ? { status: "failed", progress: 0, jobId: jobId! }
        : query.data;
    return { data };
}
