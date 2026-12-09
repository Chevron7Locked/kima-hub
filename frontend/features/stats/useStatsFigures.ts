import { useState } from "react";
import { useStatsQuery } from "@/hooks/useQueries";
import type { Period, StatsResponse } from "./types";

/**
 * The figures to show for a period. The last figures loaded stay while another period loads or fails, so two periods
 * can be compared; `data` is null only before the first load has answered.
 */
export function useStatsFigures(period: Period, enabled: boolean) {
    const stats = useStatsQuery(period, enabled);
    const [kept, setKept] = useState<StatsResponse | null>(null);
    if (stats.data && stats.data !== kept) setKept(stats.data);
    const data = stats.data ?? kept;
    return {
        data,
        failed: stats.isError,
        reloading: data !== null && stats.isFetching,
        retry: () => void stats.refetch(),
    };
}
