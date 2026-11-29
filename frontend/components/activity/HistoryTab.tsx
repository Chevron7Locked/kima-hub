"use client";

import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Trash2, RotateCcw } from "lucide-react";
import { api } from "@/lib/api";
import { noticeNothingFetched } from "@/lib/soulseekNotices";
import { GradientSpinner } from "../ui/GradientSpinner";
import { useDownloadHistory, type DownloadHistoryItem } from "@/hooks/useNotifications";
import { DownloadRow, RowAction } from "./DownloadRow";
import { usePublicConfig } from "@/hooks/useQueries";
import { ListHeader } from "./ListHeader";

export function HistoryTab() {
    const queryClient = useQueryClient();
    const { history, isLoading: loading } = useDownloadHistory();
    const { canAcquire } = usePublicConfig();
    const [retrying, setRetrying] = useState<Set<string>>(new Set());
    const [retryFailed, setRetryFailed] = useState<Record<string, string>>({});

    const setHistory = (update: (prev: DownloadHistoryItem[]) => DownloadHistoryItem[]) =>
        queryClient.setQueryData<DownloadHistoryItem[]>(["download-history"], (prev = []) => update(prev));

    const handleClear = async (id: string) => {
        try {
            await api.clearDownloadFromHistory(id);
            setHistory((prev) => prev.filter((h) => h.id !== id));
        } catch (error) {
            console.error("Failed to clear download:", error);
        }
    };

    const handleClearAll = async () => {
        try {
            await api.clearAllDownloadHistory();
            setHistory(() => []);
        } catch (error) {
            console.error("Failed to clear all history:", error);
        }
    };

    const handleRetry = async (id: string, subject: string) => {
        setRetrying((prev) => new Set(prev).add(id));
        setRetryFailed(({ [id]: _, ...rest }) => rest);
        try {
            const result = await api.retryFailedDownload(id);
            if (!result.success) throw new Error("The retry did not start");
            noticeNothingFetched(result, subject, id);
            // Another person's download may still fail, so the failed row stays to retry.
            if (!result.alreadyQueued) setHistory((prev) => prev.filter((h) => h.id !== id));
            queryClient.invalidateQueries({ queryKey: ["active-downloads"] });
        } catch (error) {
            // A retry that could not start answers a non-2xx status. When its replacement was made and failed, that
            // job takes the failed job's place on the list, so the notice goes on both.
            const reason = error instanceof Error ? error.message : "The retry did not start";
            const replacement = (error as { data?: { newJobId?: unknown } })?.data?.newJobId;
            const notice = `Retry failed: ${reason}`;
            setRetryFailed((prev) => ({ ...prev, [id]: notice, ...(typeof replacement === "string" ? { [replacement]: notice } : {}) }));
            if (typeof replacement === "string") queryClient.invalidateQueries({ queryKey: ["download-history"] });
        } finally {
            setRetrying((prev) => {
                const next = new Set(prev);
                next.delete(id);
                return next;
            });
        }
    };

    const completed = history.filter((h) => h.status === "completed");
    const failed = history.filter((h) => h.status === "failed");

    if (loading) {
        return (
            <div className="flex items-center justify-center py-8">
                <GradientSpinner size="sm" />
            </div>
        );
    }

    if (history.length === 0) {
        return <p className="px-3 py-4 text-xs text-[var(--text-muted)]">no finished downloads yet</p>;
    }

    return (
        <div className="flex flex-col h-full">
            <ListHeader action={{ label: "clear all", onClick: handleClearAll }} />

            <div className="flex-1 overflow-y-auto">
                {failed.length > 0 && (
                    <Section label="failed" count={failed.length}>
                        {failed.map((item) => (
                            <DownloadRow
                                key={item.id}
                                item={item}
                                tone="failed"
                                notice={retryFailed[item.id]}
                                actions={
                                    <>
                                        {canAcquire && (
                                            <RowAction
                                                label={`retry ${item.subject}`}
                                                onClick={() => handleRetry(item.id, item.subject)}
                                                disabled={retrying.has(item.id)}
                                            >
                                                {retrying.has(item.id) ? <GradientSpinner size="sm" /> : <RotateCcw className="size-4" />}
                                            </RowAction>
                                        )}
                                        <RowAction label={`remove ${item.subject} from history`} onClick={() => handleClear(item.id)} danger>
                                            <Trash2 className="size-4" />
                                        </RowAction>
                                    </>
                                }
                            />
                        ))}
                    </Section>
                )}
                {completed.length > 0 && (
                    <Section label="completed" count={completed.length}>
                        {completed.map((item) => (
                            <DownloadRow
                                key={item.id}
                                item={item}
                                tone="completed"
                                actions={
                                    <RowAction label={`remove ${item.subject} from history`} onClick={() => handleClear(item.id)} danger>
                                        <Trash2 className="size-4" />
                                    </RowAction>
                                }
                            />
                        ))}
                    </Section>
                )}
            </div>
        </div>
    );
}

function Section({ label, count, children }: { label: string; count: number; children: ReactNode }) {
    return (
        <section className="pb-2">
            <h3 className="sticky top-0 z-10 flex items-baseline gap-2 bg-[var(--bg-chrome)]/95 px-4 py-2 backdrop-blur-sm">
                <span className="text-[0.6875rem] tracking-[0.12em] text-[var(--text-muted)]">{label}</span>
                <span className="text-[0.6875rem] tabular-nums text-[var(--text-muted)] opacity-60">{count}</span>
            </h3>
            <ul className="space-y-0.5 px-2">{children}</ul>
        </section>
    );
}
