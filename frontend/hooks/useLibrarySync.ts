"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type ApiError } from "@/lib/api";
import { notify } from "@/lib/notify";
import { scanEnded, scanUnreachable, useScanStatus } from "./useScanStatus";

/**
 * The "sync library" action every navigation surface offers: starts a library scan and reports `syncing` until it
 * ends, from SSE events and a 2 s read, so a missed event cannot leave a button spinning. While the server does not
 * answer the button rests and the tray hears nothing: the scan is read again when it does. A scan this request queued
 * is reported by the server's own tray row; one it joined may have none, so a failure there is filed under the same
 * key. Resolves true if started.
 */
export function useLibrarySync() {
    const queryClient = useQueryClient();
    const [scan, setScan] = useState<{ jobId: string; joined: boolean } | null>(null);

    const { data: scanStatus } = useScanStatus(scan?.jobId ?? null);

    const syncing = !!scan && !scanEnded(scanStatus?.status) && !scanUnreachable(scanStatus?.status);

    // Each scan is reported once, whatever the status does after it ends.
    const reported = useRef<typeof scan>(null);
    useEffect(() => {
        if (!scan || reported.current === scan || !scanEnded(scanStatus?.status)) return;
        reported.current = scan;
        if (scanStatus?.status === "failed" && scan.joined) {
            notify.error("library scan failed", { groupKey: "library-scan" });
        }
    }, [scan, scanStatus]);

    const sync = async (): Promise<boolean> => {
        if (syncing) return false;
        try {
            const response = await api.scanLibrary();
            // Every manual scan has the same job id; the last scan's "completed" must not stand in for this one.
            queryClient.removeQueries({ queryKey: ["scan-status", response.jobId] });
            setScan({ jobId: response.jobId, joined: response.queued === false });
            return true;
        } catch (error) {
            // A refused scan never starts, so nothing else reports it.
            notify.error(
                (error as ApiError | null)?.status === 403
                    ? "only an admin can scan the library"
                    : "couldn't start the library scan",
                { groupKey: "library-scan-start" },
            );
            return false;
        }
    };

    return { sync, syncing };
}
