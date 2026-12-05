import { randomBytes } from "crypto";
import { redisClient } from "./redis";
import { logger } from "./logger";
import { LockHeldError, LockLostError, LockUnavailableError } from "./lockErrors";
import { deleteIfToken, pexpireIfToken } from "./tokenGuardedKey";

/**
 * What `release` found: "released" (the lock was this lease's and is freed), "lost" (it had expired or another holder
 * had taken it, and was left alone) or "unreachable" (Redis could not be asked; the lock frees on its own at its ttl).
 */
type ReleaseOutcome = "released" | "lost" | "unreachable";

/** A taken lock. Its token is drawn fresh at each acquire, so it lets go of, and renews, only its own take. */
export interface LockLease {
  /** Aborts, with a LockLostError, once the lock is known to be lost: a renewal (see keepAlive) or the release found it
   * expired or another holder's, or renewals could not reach Redis for a whole ttl so it has expired. Work that must
   * not run unlocked checks it. */
  readonly signal: AbortSignal;
  /**
   * Frees the lock if it is still this lease's. A lost lock is logged, once per lease. A second release answers as the
   * first did.
   */
  release(): Promise<ReleaseOutcome>;
  /**
   * Renew the lock's expiry every third of the ttl it was acquired with, until the returned stop is called.
   * A process that dies stops renewing, so its lock frees within that ttl.
   */
  keepAlive(): () => void;
}

/** Taken, held by someone else, or not known because Redis could not be reached. */
export type LockResult =
  | { outcome: "acquired"; lease: LockLease }
  | { outcome: "held" }
  | { outcome: "unavailable"; error: unknown };

/** How long `withLock` asks again for a held lock (`waitMs`, none by default), and how often (`pollMs`). */
export interface LockWait {
  waitMs?: number;
  pollMs?: number;
}

export class DistributedLock {
  constructor(private redis: typeof redisClient) {}

  async acquire(key: string, ttlMs: number): Promise<LockResult> {
    const lockKey = `lock:${key}`;
    const token = randomBytes(16).toString("hex");
    try {
      const result = await this.redis.set(lockKey, token, "PX", ttlMs, "NX");
      if (result !== "OK") return { outcome: "held" };
    } catch (error) {
      return { outcome: "unavailable", error };
    }
    return { outcome: "acquired", lease: this.lease(key, token, ttlMs) };
  }

  /** Whether anyone holds the lock now. Throws when Redis cannot be asked. */
  async isHeld(key: string): Promise<boolean> {
    return (await this.redis.exists(`lock:${key}`)) > 0;
  }

  private lease(key: string, token: string, ttlMs: number): LockLease {
    const lockKey = `lock:${key}`;
    const controller = new AbortController();
    let lostLogged = false;
    let released: ReleaseOutcome | null = null;
    let confirmedAt = Date.now();

    const markLost = (why: string) => {
      if (!lostLogged) {
        lostLogged = true;
        logger.warn(`[Lock] ${key} was lost: ${why}`);
      }
      if (!controller.signal.aborted) controller.abort(new LockLostError(key));
    };

    return {
      signal: controller.signal,
      release: async () => {
        // "released" and "lost" are final. "unreachable" is not: a later release asks Redis again.
        if (released) return released;
        let outcome: ReleaseOutcome;
        try {
          outcome = (await deleteIfToken(this.redis, lockKey, token)) ? "released" : "lost";
        } catch {
          logger.warn(`[Lock] ${key} could not be released, Redis is unreachable: it frees itself within ${ttlMs} ms`);
          return "unreachable";
        }
        released = outcome;
        if (outcome === "lost") markLost("it expired or another holder took it before it was released");
        return outcome;
      },
      keepAlive: () => {
        let timer: NodeJS.Timeout | null = null;
        const renew = async () => {
          if (released) return;
          // Stamped before asking: the key was extended no earlier than this, so the lock is never thought held longer
          // than it is.
          const askedAt = Date.now();
          try {
            const kept = await pexpireIfToken(this.redis, lockKey, token, ttlMs);
            if (kept) {
              confirmedAt = askedAt;
              return;
            }
            markLost("it expired or another holder took it while it was held");
            stop();
          } catch {
            // One missed renewal is retried on the next tick; the lock lasts its ttl from the last one that landed.
            // Lost once the next tick could land after the expiry, so the signal never fires late.
            if (Date.now() - confirmedAt + Math.floor(ttlMs / 3) >= ttlMs) {
              markLost(`Redis was unreachable for its whole ${ttlMs} ms lease`);
              stop();
            }
          }
        };
        const schedule = () => {
          timer = setTimeout(async () => {
            await renew();
            if (timer) schedule();
          }, Math.max(1, Math.floor(ttlMs / 3)));
          timer.unref();
        };
        const stop = () => {
          if (timer) clearTimeout(timer);
          timer = null;
        };
        schedule();
        return stop;
      },
    };
  }

  /**
   * Runs `callback` under the lock, renewing it while it runs. The callback is handed a signal that aborts if the lock
   * is lost; a long one checks it at its natural steps. A held lock is asked for again every `pollMs` until `waitMs`
   * (none by default) has passed. Throws LockHeldError or LockUnavailableError when not taken.
   */
  async withLock<T>(
    key: string,
    ttlMs: number,
    callback: (signal: AbortSignal) => Promise<T>,
    { waitMs = 0, pollMs = 500 }: LockWait = {},
  ): Promise<T> {
    const deadline = Date.now() + waitMs;
    let result = await this.acquire(key, ttlMs);
    while (result.outcome === "held" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      result = await this.acquire(key, ttlMs);
    }
    if (result.outcome === "held") throw new LockHeldError(key);
    if (result.outcome === "unavailable") throw new LockUnavailableError(key, result.error);

    const stopRenewal = result.lease.keepAlive();
    try {
      return await callback(result.lease.signal);
    } finally {
      stopRenewal();
      await result.lease.release();
    }
  }
}

// Singleton instance
export const distributedLock = new DistributedLock(redisClient);
