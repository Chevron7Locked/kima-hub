import { logger } from "../utils/logger";
import { withTimeout } from "../utils/timeout";

/**
 * The turns of one periodic sweep. A turn starts the work only once the previous turn's work has settled; a turn that
 * finds it still working logs a warn and returns. A turn rejects with a TimeoutError named `${label} timed out` when
 * the work outlives `budgetMs`, and the work goes on; the guard follows the work, not the timeout.
 */
export function guardedTurn(label: string, work: () => Promise<void>, budgetMs: number): () => Promise<void> {
    let inFlight: Promise<void> | null = null;
    return async () => {
        if (inFlight) {
            logger.warn(`${label}: the previous run is still working, so this turn is skipped`);
            return;
        }
        // The async wrapper turns a synchronous throw into a rejection, so it clears the guard too.
        const run = (async () => work())();
        inFlight = run;
        const clear = () => {
            inFlight = null;
        };
        run.then(clear, clear);
        await withTimeout(run, budgetMs, `${label} timed out`);
    };
}
