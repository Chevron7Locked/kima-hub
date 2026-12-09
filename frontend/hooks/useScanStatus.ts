"use client";

import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

type ScanStatus = {
    status: string;
    progress: number;
    jobId: string;
    result?: { tracksAdded: number; tracksUpdated: number; tracksMissing: number };
    error?: string;
};

export const scanEnded = (status?: string) => status === "completed" || status === "failed";
export const scanUnreachable = (status?: string) => status === "unreachable";

const UNREACHABLE_POLL_MS = 10_000;
const FAILED_READS_BEFORE_UNREACHABLE = 6;

/**
 * The status of one library scan job: SSE events fill the `["scan-status", jobId]` cache, and a 2 s read backs them
 * up until the scan ends. A job the server no longer knows (404) has ended, so it reads completed. Six failed reads in
 * a row read "unreachable", which is not an outcome: the scan may be running or done, so it is asked again every 10 s
 * and reads as the server says once it answers. A new sync clears the job's cache entry, which restarts that count.
 */
export function useScanStatus(jobId: string | null) {
    const queryClient = useQueryClient();
    const failedReads = useRef(0);
    const generation = useRef(0);
    useEffect(() => {
        failedReads.current = 0;
        generation.current++;
        return queryClient.getQueryCache().subscribe((event) => {
            if (event.type !== "removed" || event.query.queryKey[1] !== jobId) return;
            failedReads.current = 0;
            generation.current++;
        });
    }, [jobId, queryClient]);

    const { data } = useQuery<ScanStatus>({
        queryKey: ["scan-status", jobId],
        queryFn: async () => {
            const startedIn = generation.current;
            try {
                const status = { ...(await api.getScanStatus(jobId!)), jobId: jobId! };
                failedReads.current = 0;
                return status;
            } catch (error) {
                if ((error as { status?: number }).status === 404) {
                    failedReads.current = 0;
                    return { status: "completed", progress: 100, jobId: jobId! };
                }
                // Once unreachable the answer is data, so a read in flight never blanks it back to "scanning".
                // A read begun before the job changed or was cleared is not a failure of the new one.
                const staleRead = startedIn !== generation.current;
                if (staleRead || ++failedReads.current < FAILED_READS_BEFORE_UNREACHABLE) throw error;
                return { status: "unreachable", progress: 0, jobId: jobId! };
            }
        },
        retry: false,
        enabled: !!jobId,
        refetchInterval: (q) => {
            if (scanEnded(q.state.data?.status)) return false;
            return scanUnreachable(q.state.data?.status) ? UNREACHABLE_POLL_MS : 2000;
        },
    });

    return { data };
}
