"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type ApiError } from "@/lib/api";
import { notify } from "@/lib/notify";
import { scanEnded, useScanStatus } from "./useScanStatus";

/**
 * The "sync library" action every navigation surface offers: starts a library scan and reports `syncing` until it
 * ends, from SSE events and a 2 s read, so a missed event cannot leave a button spinning. Resolves true if started.
 */
export function useLibrarySync() {
    const queryClient = useQueryClient();
    const [scanJobId, setScanJobId] = useState<string | null>(null);
    const [failedScans, setFailedScans] = useState(0);

    const { data: scanStatus } = useScanStatus(scanJobId);

    const syncing = !!scanJobId && !scanEnded(scanStatus?.status);

    if (scanStatus && scanJobId && scanEnded(scanStatus.status)) {
        setScanJobId(null);
        if (scanStatus.status === "failed") setFailedScans((n) => n + 1);
    }

    // A scan that failed, or whose progress could not be read, would otherwise just stop the spinner.
    useEffect(() => {
        if (failedScans > 0) notify.error("the library scan didn't finish", { groupKey: "library-scan-failed" });
    }, [failedScans]);

    const sync = async (): Promise<boolean> => {
        if (syncing) return false;
        try {
            const response = await api.scanLibrary();
            // Every manual scan has the same job id; the last scan's "completed" must not stand in for this one.
            queryClient.removeQueries({ queryKey: ["scan-status", response.jobId] });
            setScanJobId(response.jobId);
            return true;
        } catch (error) {
            // A refused scan never starts, so nothing else reports it.
            notify.error(
                (error as ApiError | null)?.status === 403
                    ? "only an admin can scan the library"
                    : "couldn't start the library scan"
            );
            return false;
        }
    };

    return { sync, syncing };
}
