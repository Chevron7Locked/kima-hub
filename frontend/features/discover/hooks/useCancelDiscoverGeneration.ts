import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { DISCOVER_STATUS_KEY, showDiscoverStatus, type DiscoverBatchStatus } from "@/lib/discover-status";

export type CancelState = "idle" | "cancelling" | "failed";

/**
 * Cancels the person's Discover generation. The week keeps showing as generating until the server answers 200; a
 * refused cancel (409 while a generate holds the lock, 503 when it cannot be taken) or a failed request leaves it
 * generating, with `state` "failed" for the control to ask for another try. A week that stops generating by itself
 * drops the refusal, so the next week's control starts clean.
 */
export function useCancelDiscoverGeneration(isGenerating: boolean, setPendingGeneration: (pending: boolean) => void) {
    const queryClient = useQueryClient();
    const [state, setState] = useState<CancelState>("idle");
    const [wasGenerating, setWasGenerating] = useState(isGenerating);
    if (isGenerating !== wasGenerating) {
        setWasGenerating(isGenerating);
        if (!isGenerating) setState("idle");
    }

    const cancel = useCallback(async () => {
        setState("cancelling");
        try {
            await api.cancelDiscoverBatch();
        } catch (error) {
            console.warn("Discover cancel refused or failed:", error);
            setState("failed");
            return;
        }
        setPendingGeneration(false);
        // A 200 means every running week of the person has ended, so the one shown counts as heard ended.
        const shown = queryClient.getQueryData<DiscoverBatchStatus>(DISCOVER_STATUS_KEY);
        showDiscoverStatus(queryClient, { active: false, status: null, lastBatchId: shown?.batchId ?? null });
        setState("idle");
    }, [queryClient, setPendingGeneration]);

    return { cancel, state };
}
