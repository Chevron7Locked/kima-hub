"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { api } from "@/lib/api";
import { useActiveDownloads } from "@/hooks/useNotifications";
import { GradientSpinner } from "../ui/GradientSpinner";
import { DownloadRow, RowAction, isQueued } from "./DownloadRow";
import { ListHeader } from "./ListHeader";

export function ActiveDownloadsTab() {
    const { downloads, isLoading: loading, refetch } = useActiveDownloads();
    const [cancelling, setCancelling] = useState<Set<string>>(new Set());

    const handleCancel = async (id: string) => {
        setCancelling((prev) => new Set(prev).add(id));
        try {
            await api.deleteDownload(id);
            refetch();
        } catch (error) {
            console.error("Failed to cancel download:", error);
        } finally {
            setCancelling((prev) => {
                const next = new Set(prev);
                next.delete(id);
                return next;
            });
        }
    };

    const handleCancelAll = async () => {
        const ids = downloads.map((d) => d.id);
        setCancelling(new Set(ids));
        try {
            await Promise.all(ids.map((id) => api.deleteDownload(id)));
            refetch();
        } catch (error) {
            console.error("Failed to cancel all downloads:", error);
            refetch();
        } finally {
            setCancelling(new Set());
        }
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center py-8">
                <GradientSpinner size="sm" />
            </div>
        );
    }

    if (downloads.length === 0) {
        return <p className="px-3 py-4 text-xs text-[var(--text-muted)]">nothing downloading right now</p>;
    }

    const queued = downloads.filter(isQueued).length;
    const running = downloads.length - queued;
    const counts = [running > 0 && `${running} downloading`, queued > 0 && `${queued} queued`].filter(Boolean);

    return (
        <div className="flex flex-col h-full">
            <ListHeader action={{ label: "cancel all", onClick: handleCancelAll, danger: true }}>
                {running > 0 && <span className="size-1.5 rounded-full bg-brand animate-pulse" aria-hidden />}
                <span className={running > 0 ? "text-brand" : undefined}>{counts.join(" · ")}</span>
            </ListHeader>

            <ul className="flex-1 space-y-0.5 overflow-y-auto p-2">
                {downloads.map((download) => (
                    <DownloadRow
                        key={download.id}
                        item={download}
                        tone="active"
                        actions={
                            <RowAction
                                label={`cancel ${download.subject}`}
                                onClick={() => handleCancel(download.id)}
                                disabled={cancelling.has(download.id)}
                                danger
                            >
                                {cancelling.has(download.id) ? (
                                    <GradientSpinner size="sm" />
                                ) : (
                                    <X className="size-4" />
                                )}
                            </RowAction>
                        }
                    />
                ))}
            </ul>
        </div>
    );
}
