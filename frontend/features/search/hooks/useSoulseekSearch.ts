import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { notify } from "@/lib/notify";
import { noticeLineFull, noticeNothingFetched, soulseekLineFull } from "@/lib/soulseekNotices";
import { searchResultStore } from "@/lib/search-result-store";
import type { SoulseekResult } from "../types";
import { openActivityPanel } from "@/hooks/useActivityPanel";

type StartOutcome = "started" | "skipped" | "failed" | "full";

interface UseSoulseekSearchProps {
    query: string;
}

interface UseSoulseekSearchReturn {
    soulseekResults: SoulseekResult[];
    isSoulseekSearching: boolean;
    isSoulseekPolling: boolean;
    soulseekEnabled: boolean;
    startedFiles: Set<string>;
    handleDownload: (result: SoulseekResult) => Promise<void>;
    handleBulkDownload: (results: SoulseekResult[]) => Promise<void>;
    uniqueUserCount: number;
}

export function useSoulseekSearch({
    query,
}: UseSoulseekSearchProps): UseSoulseekSearchReturn {
    const queryClient = useQueryClient();
    const [soulseekResults, setSoulseekResults] = useState<SoulseekResult[]>([]);
    const [isSoulseekSearching, setIsSoulseekSearching] = useState(false);
    const [soulseekEnabled, setSoulseekEnabled] = useState(false);
    const [startedFiles, setStartedFiles] = useState<Set<string>>(new Set());
    const [isComplete, setIsComplete] = useState(false);
    const [hasActiveSearch, setHasActiveSearch] = useState(false);

    const searchIdRef = useRef<string | null>(null);
    // Read at once by a second press that lands before the first one's state has rendered.
    const startedRef = useRef<Set<string>>(new Set());
    // Counts replaced result sets, so a start from an older set cannot mark or unmark the new one's files.
    const generationRef = useRef(0);
    const setStarted = useCallback((key: string, started: boolean) => {
        if (started) startedRef.current.add(key);
        else startedRef.current.delete(key);
        setStartedFiles(new Set(startedRef.current));
    }, []);
    const clearStarted = useCallback(() => {
        generationRef.current += 1;
        startedRef.current.clear();
        setStartedFiles(new Set());
    }, []);

    useEffect(() => {
        const checkSoulseekStatus = async () => {
            try {
                const status = await api.getSlskdStatus();
                setSoulseekEnabled(Boolean(status.enabled));
            } catch (error) {
                console.error("Failed to check Soulseek status:", error);
                setSoulseekEnabled(false);
            }
        };

        checkSoulseekStatus();
    }, []);

    // Soulseek search with SSE streaming
    useEffect(() => {
        if (!query.trim() || !soulseekEnabled) return;

        let cancelled = false;
        const cleanupRef = { current: () => {} };

        const timer = setTimeout(async () => {
            if (cancelled) return;

            if (searchIdRef.current) {
                searchResultStore.clear(searchIdRef.current);
            }

            setIsSoulseekSearching(true);
            setIsComplete(false);
            setHasActiveSearch(false);
            setSoulseekResults([]);

            try {
                const { searchId } = await api.searchSoulseek(query);
                if (cancelled) {
                    searchResultStore.clear(searchId);
                    return;
                }

                searchIdRef.current = searchId;
                setIsSoulseekSearching(false);
                setHasActiveSearch(true);

                const syncFromStore = () => {
                    if (cancelled) return;
                    const session = searchResultStore.getSession(searchId);
                    if (session) {
                        setSoulseekResults([...session.results]);
                        if (session.complete) {
                            setIsComplete(true);
                        }
                    }
                };

                const unsubscribe = searchResultStore.subscribe(searchId, syncFromStore);

                // Immediately check for results that arrived during the POST roundtrip
                syncFromStore();

                cleanupRef.current = () => {
                    unsubscribe();
                    searchResultStore.clear(searchId);
                };
            } catch (error) {
                if (cancelled) return;
                console.error("Soulseek search error:", error);
                if (error instanceof Error && error.message?.includes("not enabled")) {
                    setSoulseekEnabled(false);
                }
                setIsSoulseekSearching(false);
            }
        }, 800);

        return () => {
            cancelled = true;
            clearTimeout(timer);
            cleanupRef.current();
            if (searchIdRef.current) {
                searchResultStore.clear(searchIdRef.current);
                searchIdRef.current = null;
            }
            setHasActiveSearch(false);
            setSoulseekResults([]);
            // New results are a fresh page: a file that failed later in the tray can be started again from them.
            clearStarted();
        };
    }, [query, soulseekEnabled, clearStarted]);

    // The "complete" event can be lost, so the search is marked complete after a
    // ceiling. Only the spinner stops; late results still arrive.
    useEffect(() => {
        if (!hasActiveSearch || isComplete) return;
        const timeout = setTimeout(() => setIsComplete(true), 45000);
        return () => clearTimeout(timeout);
    }, [hasActiveSearch, isComplete]);

    // A file the server started stays marked until the results are replaced; a failed or empty start is unmarked.
    // In a bulk run a full line is answered quietly, so the run files one notice for all the files it could not start.
    const startOne = useCallback(async (result: SoulseekResult, bulk: boolean): Promise<StartOutcome> => {
        const downloadKey = `${result.username}:${result.path}`;
        if (startedRef.current.has(downloadKey)) return "skipped";
        const generation = generationRef.current;
        const unmark = () => {
            if (generation === generationRef.current) setStarted(downloadKey, false);
        };
        setStarted(downloadKey, true);
        try {
            const reply = await api.downloadFromSoulseek(
                result.username,
                result.path,
                result.filename,
                result.size,
                result.parsedArtist,
                result.parsedAlbum,
                result.parsedTitle,
            );

            if (noticeNothingFetched(reply, result.filename, downloadKey)) {
                unmark();
                return "failed";
            }
            if (typeof window !== "undefined") {
                openActivityPanel("downloads");
                queryClient.invalidateQueries({ queryKey: ["notifications"] });
            }
            return "started";
        } catch (error) {
            unmark();
            if (bulk && soulseekLineFull(error)) return "full";
            console.error("Download error:", error);
            notify.error("failed to start download", { message: error instanceof Error ? error.message : undefined });
            return "failed";
        }
    }, [queryClient, setStarted]);

    const handleDownload = useCallback(async (result: SoulseekResult) => {
        await startOne(result, false);
    }, [startOne]);

    const handleBulkDownload = useCallback(async (results: SoulseekResult[]) => {
        // Four concurrent kickoffs. A failure does not stop the rest, but a full line does: the files not yet
        // sent stay unmarked, and one notice counts them with those the line refused.
        const POOL_SIZE = 4;
        let next = 0;
        let refused = 0;
        const worker = async () => {
            while (next < results.length && refused === 0) {
                const result = results[next++];
                if ((await startOne(result, true)) === "full") refused += 1;
            }
        };
        await Promise.all(
            Array.from(
                { length: Math.min(POOL_SIZE, results.length) },
                () => worker(),
            ),
        );
        if (refused === 0) return;
        const unsent = results
            .slice(next)
            .filter((r) => !startedRef.current.has(`${r.username}:${r.path}`)).length;
        noticeLineFull(refused + unsent);
    }, [startOne]);

    const uniqueUserCount = useMemo(
        () => new Set(soulseekResults.map((r) => r.username)).size,
        [soulseekResults],
    );

    return {
        soulseekResults,
        isSoulseekSearching,
        isSoulseekPolling: !isComplete && !isSoulseekSearching && hasActiveSearch && !!query.trim() && soulseekEnabled,
        soulseekEnabled,
        startedFiles,
        handleDownload,
        handleBulkDownload,
        uniqueUserCount,
    };
}
