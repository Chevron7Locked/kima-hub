/**
 * Async utilities for batched processing
 * Prevents event loop blocking during long-running operations
 */

/**
 * Yield to the event loop - prevents blocking during long operations
 */
export function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Retry a function on transient network errors (ECONNRESET, ETIMEDOUT, AbortError)
 * with linear backoff (2s, 4s). Non-retryable errors are re-thrown immediately.
 */
export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
    const attempts = 3;
    const delayMs = 2000;
    for (let i = 0; i < attempts; i++) {
        try {
            return await fn();
        } catch (err: any) {
            const isRetryable = err?.code === "ECONNRESET" || err?.code === "ETIMEDOUT" || err?.name === "AbortError";
            if (!isRetryable || i === attempts - 1) throw err;
            await new Promise(r => setTimeout(r, delayMs * (i + 1)));
        }
    }
    throw new Error("unreachable");
}

/**
 * Resolves when a set of tracked promises has emptied, work added while waiting included, or after `timeoutMs` when one
 * is given. The set's owner removes each promise as it ends; a failed one is waited for, not thrown.
 */
export async function whenDrained(tracked: Set<Promise<unknown>>, timeoutMs?: number): Promise<void> {
    let abandoned = false;
    const drained = (async () => {
        while (!abandoned && tracked.size > 0) await Promise.allSettled([...tracked]);
    })();
    if (timeoutMs === undefined) return drained;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([drained, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    abandoned = true;
    clearTimeout(timer);
}

