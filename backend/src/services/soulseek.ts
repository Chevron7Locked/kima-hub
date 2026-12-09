/**
 * Soulseek integration using vendored soulseek-ts library.
 * Provides search, download, and batch operations against the Soulseek P2P network.
 */

import path from "path";
import { pathInMusicFolder, placeInMusicFolder, placeKey } from "../utils/musicFolderPath";
import fs from "fs";
import { randomUUID } from "crypto";
import { mkdir } from "fs/promises";
import PQueue from "p-queue";
import { SlskClient, resolveSlskClient } from "../lib/soulseek/client";
import { peerFaultKind, type PeerFaultKind } from "../lib/soulseek/errors";
import type { Download } from "../lib/soulseek/downloads";
import { configureSlskd, DOWNLOAD_RETRY_TIMEOUT_MS } from "../lib/soulseek/slskd-client";
import type { FileSearchResponse } from "../lib/soulseek/messages/from/peer";
import { FileAttribute } from "../lib/soulseek/messages/common";
import { getSystemSettings, soulseekConcurrentDownloads, SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT } from "../utils/systemSettings";
import { onSystemSettingsChange } from "../utils/systemSettingsListeners";
import { sessionLog } from "../utils/playlistLogger";
import { logger } from "../utils/logger";
import { distributedLock } from "../utils/distributedLock";
import { LockHeldError, LockLostError } from "../utils/lockErrors";
import { redisClient } from "../utils/redis";
import { soulseekLogin } from "./soulseekLogin";
import {
    soulseekConnectionStatus,
    soulseekSearchesTotal,
    soulseekSearchDuration,
    soulseekDownloadsTotal,
    soulseekDownloadDuration
} from "../utils/metrics";
import { sourcePauseController } from "./sourcePauseController";
import { failureReason, UNEXPECTED_FAILURE } from "./downloads/failureReason";
import { IntegrationError } from "../utils/errors";
import { soulseekConfigured } from "../utils/soulseekConfigured";
import { nameKey, nameWords } from "./nameFold";

const SOULSEEK_LOCK_KEY = "soulseek:connection";

/** Where a user's recent download failures are counted. */
const failedUserKey = (username: string) => `soulseek:failed-user:${username}`;

/**
 * Adds one failure to a user's record and renews its expiry in one step. A record that is not JSON, or has no numeric
 * `failures`, counts again from 1. Returns the count and whether the record was unreadable.
 */
const COUNT_FAILURE = `
local failures, restarted = 0, 0
local raw = redis.call('GET', KEYS[1])
if raw then
    local ok, record = pcall(cjson.decode, raw)
    if ok and type(record) == 'table' and type(record.failures) == 'number' then
        failures = record.failures
    else
        restarted = 1
    end
end
failures = failures + 1
redis.call('SETEX', KEYS[1], ARGV[1], cjson.encode({ failures = failures, lastFailure = ARGV[2] }))
return { failures, restarted }
`;

/** Who is asking for a connection: a search or download, the startup connect, or a reset that connects now. */
type ConnectMode = "request" | "background" | "force";

export interface SearchResult {
    user: string;
    file: string;
    size: number;
    slots: boolean;
    bitrate?: number;
    speed: number;
}

interface TrackMatch {
    username: string;
    filename: string;
    fullPath: string;
    size: number;
    bitRate?: number;
    quality: string;
    score: number;
}

/** A file as the file system knows it, whatever its name: a move keeps it, a replacement does not. */
export type FileIdentity = { dev: number; ino: number };

/**
 * How one download ended. `diskFault` marks a full or read-only disk: it is this machine's, so no other
 * peer can do better and a search stops trying them.
 */
interface DownloadResult {
    success: boolean;
    error?: string;
    diskFault?: boolean;
    /** On success, the file this download wrote at the destination, so a caller removes only its own. */
    landed?: FileIdentity;
    /** On success, a file was already at the destination and this one replaced it: the place is not this try's own. */
    replaced?: true;
}

/**
 * What a caller hears of its songs' downloads: each change adds to a count of songs waiting for a free download
 * and of songs downloading. An album that is told can tell its own time from the time it waits on other albums.
 */
export type TransferWatch = (change: { waiting?: number; running?: number }) => void;

type DownloadOptions = {
    signal?: AbortSignal;
    watch?: TransferWatch;
    /**
     * Asked just before the file is moved into place: true keeps the file already at the destination, and the download
     * removes its own and succeeds with no `landed`.
     */
    keep?: () => Promise<boolean>;
};

/** What a download stopped by its caller answers. */
const cancelled = (): DownloadResult => ({ success: false, error: "Cancelled" });

const STOPPED = Symbol("stopped");

/** Settles with the work, or with STOPPED the moment the signal fires; stopped work runs on, its error logged. */
function unlessStopped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | typeof STOPPED> {
    if (!signal) return work;
    return new Promise((resolve, reject) => {
        const stop = () => {
            work.catch((err) => logger.debug(`[Soulseek] Stopped step failed afterwards: ${err?.message ?? err}`));
            resolve(STOPPED);
        };
        if (signal.aborted) return stop();
        signal.addEventListener("abort", stop, { once: true });
        work.finally(() => signal.removeEventListener("abort", stop)).then(resolve, reject);
    });
}

/** Settles with STOPPED when `signal` fires before the work `started`; never otherwise. */
function stoppedWhileWaiting(work: Promise<unknown>, signal: AbortSignal | undefined, started: () => boolean) {
    work.catch(() => undefined);
    return new Promise<typeof STOPPED>((resolve) => {
        if (!signal) return;
        const stop = () => { if (!started()) resolve(STOPPED); };
        if (signal.aborted) return stop();
        signal.addEventListener("abort", stop, { once: true });
        work.finally(() => signal.removeEventListener("abort", stop)).catch(() => undefined);
    });
}

/** Write errors that mean the disk (not the peer, and not the path) is why nothing can be saved. */
const DISK_FAULT_CODES = new Set(["ENOSPC", "EROFS", "EDQUOT"]);

/** Faults of this machine while setting a download up (no handles left, no permission): the peer is not to blame. */
const LOCAL_FAULT_CODES = new Set(["EMFILE", "ENFILE", "EACCES", "EPERM", "ENAMETOOLONG", ...DISK_FAULT_CODES]);

/** A partial file this old cannot belong to a download still going: a download that stalls ends within minutes. */
const STALE_PART_AGE_MS = 60 * 60 * 1000;

/** A downloads folder is walked for stale partial files at most this often. */
const PART_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** A try's partial file is named whole `.<uuid>.part`. A file someone else named `.part` is not ours to sweep. */
const OWN_PART_NAME = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/i;

/** What a failed transfer from a peer was: its kind when the peer faulted, else by its message. */
type PeerFault = PeerFaultKind | "file_not_found" | "unknown";

/** A failed peer transfer's reason when `failureReason` has no plainer one, by what `categorizeError` makes of it. */
const PEER_FAULT_REASONS: Partial<Record<PeerFault, string>> = {
    offline: "The Soulseek peer is offline",
    timeout: "The Soulseek peer took too long to answer",
    connection: "The connection to the Soulseek peer broke",
    file_not_found: "The Soulseek peer no longer shares the file",
};

/** Whether an error is the peer's: a `PeerFaultError`, or a socket error by its code. Any other error is ours. */
export function isPeerFault(err: unknown): boolean {
    return peerFaultKind(err) !== undefined;
}

/** `{ diskFault: true }` for an error whose code says the disk is full or read-only, else nothing. */
const diskFaultOf = (err: { code?: string } | undefined) =>
    DISK_FAULT_CODES.has(err?.code ?? "") ? { diskFault: true } : {};

const diskFaultMessage = (error?: string) =>
    `Disk error, no other peer tried: ${error ?? "unknown"}`;

/** What became of one track of a batch: downloaded, or not and why. */
export interface TrackOutcome {
    downloaded: boolean;
    error?: string;
}

interface SearchTrackResult {
    found: boolean;
    bestMatch: TrackMatch | null;
    allMatches: TrackMatch[];
}

/** Removes a download's partial file last written before `cutoff` (any, by default), logging what it cannot. */
async function removeOwnPartFile(file: string, cutoff = Infinity): Promise<void> {
    try {
        const stat = await fs.promises.lstat(file);
        if (!stat.isFile() || stat.mtimeMs >= cutoff) return;
        await fs.promises.rm(file, { force: true });
        logger.debug(`[Soulseek] Removed a stale partial file: ${file}`);
    } catch (err) {
        logger.debug(`[Soulseek] Could not remove ${file}: ${(err as Error).message}`);
    }
}

/** A song's place under `Singles/`, reusing folders and a file there differing only in case or Unicode form. */
function singlesPath(musicPath: string, artistName: string, albumName: string, fileName: string): Promise<string> {
    return placeInMusicFolder(musicPath, "Singles", artistName, albumName, fileName);
}

interface RateLimiterWaiter {
    resolve: () => void;
    reject: (err: Error) => void;
    settled: boolean;
    timeout: NodeJS.Timeout | null;
}

/**
 * Sliding window rate limiter for Soulseek searches. slsk-batchdl's empirically safe limit is 34 searches / 220s; we
 * use 30 / 220s (~8.2/min) for margin.
 */
class SlidingWindowRateLimiter {
    private timestamps: number[] = [];
    private waitQueue: RateLimiterWaiter[] = [];
    private drainTimer: NodeJS.Timeout | null = null;

    constructor(
        private readonly maxRequests: number = 30,
        private readonly windowMs: number = 220_000,
        private readonly maxWaitMs: number = 600_000
    ) {}

    async acquire(signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError');
        }

        const now = Date.now();
        const windowStart = now - this.windowMs;
        this.timestamps = this.timestamps.filter(t => t > windowStart);

        if (this.timestamps.length < this.maxRequests) {
            this.timestamps.push(now);
            return;
        }

        // Window is full -- wait for the oldest entry to expire
        const oldestInWindow = this.timestamps[0];
        const waitMs = oldestInWindow + this.windowMs - now;

        if (waitMs > this.maxWaitMs) {
            throw new Error(`Rate limiter wait ${Math.round(waitMs / 1000)}s exceeds max ${Math.round(this.maxWaitMs / 1000)}s`);
        }

        return new Promise<void>((resolve, reject) => {
            const entry: RateLimiterWaiter = { resolve, reject, settled: false, timeout: null };
            this.waitQueue.push(entry);

            const onAbort = () => {
                if (entry.settled) return;
                entry.settled = true;
                if (entry.timeout) clearTimeout(entry.timeout);
                const idx = this.waitQueue.indexOf(entry);
                if (idx !== -1) this.waitQueue.splice(idx, 1);
                reject(new DOMException('The operation was aborted.', 'AbortError'));
            };

            signal?.addEventListener('abort', onAbort, { once: true });

            entry.timeout = setTimeout(() => {
                if (entry.settled) return;
                entry.settled = true;
                const idx = this.waitQueue.indexOf(entry);
                if (idx !== -1) {
                    this.waitQueue.splice(idx, 1);
                }
                signal?.removeEventListener('abort', onAbort);
                this.timestamps.push(Date.now());
                resolve();
            }, waitMs);

            if (!this.drainTimer && this.waitQueue.length === 1) {
                this.drainTimer = setTimeout(() => {
                    this.drainTimer = null;
                    this.drainQueue();
                }, waitMs);
            }
        });
    }

    private drainQueue(): void {
        const now = Date.now();
        const windowStart = now - this.windowMs;
        this.timestamps = this.timestamps.filter(t => t > windowStart);

        while (this.waitQueue.length > 0 && this.timestamps.length < this.maxRequests) {
            const entry = this.waitQueue.shift()!;
            if (entry.settled) continue;
            entry.settled = true;
            if (entry.timeout) {
                clearTimeout(entry.timeout);
            }
            this.timestamps.push(now);
            entry.resolve();
        }

        if (this.waitQueue.length > 0 && this.timestamps.length > 0) {
            const oldestInWindow = this.timestamps[0];
            const waitMs = oldestInWindow + this.windowMs - Date.now();
            if (waitMs > 0) {
                this.drainTimer = setTimeout(() => {
                    this.drainTimer = null;
                    this.drainQueue();
                }, waitMs);
            }
        }
    }

    destroy(): void {
        if (this.drainTimer) {
            clearTimeout(this.drainTimer);
            this.drainTimer = null;
        }
        for (const entry of this.waitQueue) {
            if (entry.timeout) {
                clearTimeout(entry.timeout);
            }
            if (!entry.settled) {
                entry.settled = true;
                entry.reject(new Error('Rate limiter destroyed'));
            }
        }
        this.waitQueue = [];
        this.timestamps = [];
    }

    get remaining(): number {
        const windowStart = Date.now() - this.windowMs;
        return Math.max(0, this.maxRequests - this.timestamps.filter(t => t > windowStart).length);
    }

    get waiting(): number {
        return this.waitQueue.length;
    }
}

class SoulseekService {
    private client: InstanceType<typeof SlskClient> | null = null;
    private connecting = false;
    private connectPromise: Promise<void> | null = null;
    /** The latest reset-and-reconnect, so the next waits for it and a caller can wait for it to settle. */
    private reconnectRun: Promise<void> = Promise.resolve();
    private lastConnectAttempt = 0;
    private failedConnectionAttempts = 0;
    private readonly MAX_BACKOFF_MS = 300000; // 5 minutes (slskd practice)
    private readonly DOWNLOAD_TIMEOUT_INITIAL = 120000;
    private readonly DOWNLOAD_TIMEOUT_RETRY = DOWNLOAD_RETRY_TIMEOUT_MS;
    private readonly MAX_DOWNLOAD_RETRIES = 20;

    private readonly FAILURE_THRESHOLD = 3;
    private readonly FAILED_USER_TTL = 86400;

    private activeDownloads = 0;
    // The one limit on transfers that albums and batches share, so the setting is the total and not per album.
    private readonly transferSlots = new PQueue({ concurrency: SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT });
    /** Counts reads of the downloads setting, so only the last one begun sets the shared number. */
    private slotReads = 0;
    private maxConcurrentDownloads = 0;

    private userConnectionCooldowns = new Map<string, number>();
    /** When each downloads folder was last swept for partial files, and that sweep: a folder is walked once an hour. */
    private partSweeps = new Map<string, { at: number; sweep: Promise<void> }>();
    private readonly USER_CONNECTION_COOLDOWN = 5000; // 5 s before retrying the same user
    private cooldownCleanupInterval: NodeJS.Timeout | null = null;

    private connectedAt: Date | null = null;
    private consecutiveEmptySearches = 0;
    private totalSearches = 0;
    private readonly MAX_CONSECUTIVE_EMPTY = 20; // 20 empty searches in a row force a reconnect

    // slskd-inspired timeouts
    private readonly CONNECT_TIMEOUT = 10000;
    private readonly LOGIN_TIMEOUT = 10000;

    private searchRateLimiter = new SlidingWindowRateLimiter(30, 220_000);

    constructor() {
        this.connectEagerly();
    }

    private async connectEagerly(): Promise<void> {
        try {
            const settings = await this.getSettings();
            const hasCreds = settings.mode === 'slskd' || !!(settings.username && settings.password);
            if (!settings.enabled || !hasCreds) {
                return;
            }
            sessionLog("SOULSEEK", "Attempting eager connection on startup...", "DEBUG");
            await this.ensureConnected("background");
            sessionLog("SOULSEEK", "Eager connection successful", "DEBUG");
        } catch (err: any) {
            sessionLog("SOULSEEK", `Eager connection failed (will retry on use): ${err.message}`, "DEBUG");
        }
    }

    private async getSettings() {
        const settings = await getSystemSettings();

        if (!settings) {
            const slskdUrl = process.env.SLSKD_URL || null;
            return {
                mode: slskdUrl ? 'slskd' : 'p2p',
                slskdUrl,
                slskdApiKey: process.env.SLSKD_API_KEY || null,
                enabled: process.env.SOULSEEK_ENABLED === 'true' || !!slskdUrl,
                username: process.env.SOULSEEK_USERNAME,
                password: process.env.SOULSEEK_PASSWORD,
                slskdDownloads: null,
            };
        }

        if (settings.soulseekEnabled === false) {
            throw new IntegrationError("Soulseek is disabled in settings", "soulseek");
        }

        const username = settings.soulseekUsername || process.env.SOULSEEK_USERNAME;
        const password = settings.soulseekPassword || process.env.SOULSEEK_PASSWORD;
        const slskdUrl = settings.slskdUrl || process.env.SLSKD_URL || null;
        const slskdApiKey = settings.slskdApiKey || process.env.SLSKD_API_KEY || null;
        // Explicit setting wins; otherwise infer slskd from a configured URL,
        // else fall back to the built-in P2P client.
        const mode = settings.soulseekMode || (slskdUrl ? 'slskd' : 'p2p');
        const isSlskd = mode === 'slskd';

        return {
            mode,
            slskdUrl,
            slskdApiKey,
            // In slskd mode no Kima-side Soulseek credentials are needed (slskd
            // holds its own account), so enablement doesn't hinge on user/pass.
            enabled: settings.soulseekEnabled ?? (isSlskd ? true : !!(username && password)),
            username,
            password,
            // slskd's download folder as this container sees it (Settings), for finding finished downloads.
            slskdDownloads: settings.soulseekDownloadPath?.trim() || null,
        };
    }

    async connect(): Promise<void> {
        const settings = await this.getSettings();

        if (!settings.enabled) {
            throw new IntegrationError("Soulseek is not enabled", "soulseek");
        }

        const isSlskd = settings.mode === 'slskd';

        if (isSlskd) {
            // slskd carries its own Soulseek account — Kima needs no credentials.
            // A cleared folder goes back to the default rather than keeping the last one set.
            configureSlskd({
                url: settings.slskdUrl,
                apiKey: settings.slskdApiKey,
                downloads: settings.slskdDownloads || process.env.SLSKD_DOWNLOADS || "/soulseek-downloads",
            });
            sessionLog("SOULSEEK", `Using slskd backend at ${settings.slskdUrl}...`);
        } else {
            if (!settings.username || !settings.password) {
                throw new IntegrationError("Soulseek credentials not configured", "soulseek");
            }
            // A second login as the account drops the first. The connection lock covers a connect only, so whoever
            // finds it free, after a wait or not, looks for a login another process already holds before making one.
            const other = await soulseekLogin.heldByOther();
            if (other) {
                const since = Number.isNaN(other.at.getTime()) ? "an unknown time" : other.at.toISOString();
                sessionLog("SOULSEEK", `Login held by ${other.by} since ${since}`, "WARN");
                throw new IntegrationError(
                    "Soulseek is signed in from another Kima process; only one can be signed in as the account",
                    "soulseek",
                );
            }
            sessionLog("SOULSEEK", `Connecting as ${settings.username}...`);
        }

        const ClientImpl = resolveSlskClient(settings.mode);
        this.client = new ClientImpl();

        this.client.on("server-error", (error: Error) => {
            sessionLog(
                "SOULSEEK",
                `Server connection error: ${error.message}`,
                "ERROR"
            );
        });

        this.client.on("peer-error", (error: Error) => {
            sessionLog(
                "SOULSEEK",
                `Peer error: ${error.message}`,
                "DEBUG"
            );
        });

        this.client.on("client-error", (error: unknown) => {
            const message =
                error instanceof Error ? error.message : String(error);
            sessionLog(
                "SOULSEEK",
                `Client error: ${message}`,
                "ERROR"
            );
        });

        this.client.on("listen-error", (error: Error) => {
            sessionLog(
                "SOULSEEK",
                `Listen error: ${error.message}`,
                "ERROR"
            );
        });

        // The socket connects asynchronously; the login can only be sent after its 'connect' event.
        sessionLog("SOULSEEK", "Waiting for server socket connection...", "DEBUG");
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error(`Server socket connection timed out after ${this.CONNECT_TIMEOUT}ms`));
            }, this.CONNECT_TIMEOUT); // 10s (slskd default)

            this.client!.server.conn.once("connect", () => {
                clearTimeout(timeout);
                sessionLog("SOULSEEK", "Server socket connected", "DEBUG");
                resolve();
            });

            this.client!.server.conn.once("error", (err: Error) => {
                clearTimeout(timeout);
                reject(err);
            });
        });

        try {
            sessionLog("SOULSEEK", "Attempting login to Soulseek server...", "DEBUG");
            await this.client.login(
                settings.username ?? "",
                settings.password ?? "",
                this.LOGIN_TIMEOUT // 10s (slskd default, reduced from 15s)
            );
            sessionLog("SOULSEEK", "Login successful", "DEBUG");
        } catch (err: any) {
            sessionLog("SOULSEEK", `Login failed: ${err.message}`, "ERROR");
            throw err;
        }

        this.connectedAt = new Date();
        // The connection lock lasts only as long as the connect, so this marker is what tells a process that waited
        // for it that this one is now logged in. slskd holds the account itself: nothing to record for it.
        if (!isSlskd) await soulseekLogin.mark();
        this.consecutiveEmptySearches = 0;
        this.failedConnectionAttempts = 0; // Reset on successful connection
        soulseekConnectionStatus.set(1);
        sessionLog("SOULSEEK", "Connected to Soulseek network");

        // Periodic cleanup of expired cooldown entries to prevent memory leak
        if (!this.cooldownCleanupInterval) {
            this.cooldownCleanupInterval = setInterval(() => {
                const now = Date.now();
                for (const [username, cooldownUntil] of this.userConnectionCooldowns.entries()) {
                    if (now >= cooldownUntil) {
                        this.userConnectionCooldowns.delete(username);
                    }
                }
            }, 5 * 60 * 1000);
        }

        // Reconnects go through ensureConnected(), which holds the distributed lock and backoff.
        const connected = this.client;
        connected.server.conn.once('close', () => {
            // Destroying a client closes its socket later. By then a reset may have connected a new client, which this
            // close says nothing about.
            if (this.client !== connected) return;
            sessionLog("SOULSEEK", "Server connection closed unexpectedly", "WARN");
            this.dropClient();
            soulseekConnectionStatus.set(0);
        });
    }

    /**
     * The one way this process lets go of its Soulseek client: destroys it, forgets it, and takes the login marker down
     * so another process may log in. A client that fails to destroy is logged and let go of all the same.
     */
    private dropClient(): void {
        if (this.client) {
            try {
                this.client.destroy();
            } catch (error) {
                logger.warn(`[Soulseek] Could not destroy the client, letting go of it anyway: ${(error as Error).message}`);
            }
        }
        this.client = null;
        this.connectedAt = null;
        void soulseekLogin.clear();
    }

    /**
     * Exponential backoff delay with jitter: 2^n * 1000ms, capped at 5 minutes, randomised +/- 25% so reconnects do not
     * arrive together.
     */
    private getReconnectDelay(): number {
        if (this.failedConnectionAttempts === 0) {
            return 0;
        }
        const exponentialDelay = Math.pow(2, this.failedConnectionAttempts - 1) * 1000;
        const cappedDelay = Math.min(exponentialDelay, this.MAX_BACKOFF_MS);
        const jitter = cappedDelay * 0.25 * (Math.random() * 2 - 1);
        return Math.round(cappedDelay + jitter);
    }

    private forceDisconnect(): void {
        const uptime = this.connectedAt
            ? Math.round((Date.now() - this.connectedAt.getTime()) / 1000)
            : 0;
        sessionLog(
            "SOULSEEK",
            `Force disconnecting (was connected for ${uptime}s)`,
            "DEBUG"
        );
        if (this.cooldownCleanupInterval) {
            clearInterval(this.cooldownCleanupInterval);
            this.cooldownCleanupInterval = null;
        }
        this.dropClient();
    }

    /**
     * Check if the server connection is alive. It does not disconnect for inactivity: TCP keepalive detects dead
     * connections, and slskd disables the inactivity timeout for server connections (inactivityTimeout: -1).
     */
    private checkConnectionHealth(): boolean {
        if (!this.client || !this.client.loggedIn) {
            return false;
        }

        if (this.client.server.conn.destroyed || !this.client.server.conn.writable) {
            sessionLog("SOULSEEK", "Server socket is dead - needs reconnect", "WARN");
            this.forceDisconnect();
            return false;
        }

        return true;
    }

    // Makes sure the client is logged in. `request` is a search or a download: during the reconnect backoff it fails at
    // once saying when to try again, because nobody should wait minutes on it. `background` (the startup connect)
    // sleeps the backoff out. `force` drops the client and connects now.
    private async ensureConnected(mode: ConnectMode = "request"): Promise<void> {
        // Whether a wait for another process's connect has been spent: it is spent once across both tries.
        const waited = { forHolder: false };
        try {
            await this.connectOnce(mode, waited);
        } catch (error) {
            // A lock lost under a connect says nothing about whether another process connected, so it is tried once
            // more.
            if (error instanceof LockLostError) {
                await this.connectOnce(mode, waited);
                return;
            }
            throw error;
        }
    }

    private async connectOnce(mode: ConnectMode, waited: { forHolder: boolean }): Promise<void> {
        const force = mode === "force";
        if (!force && this.client && this.client.loggedIn) {
            if (this.checkConnectionHealth()) {
                return;
            }
        }

        if (force && this.client) {
            this.forceDisconnect();
        }

        // The backoff is not slept inside the lock: the lock covers a connect (its connect and login timeouts add up to
        // 20 s) and is renewed while it runs, and a caller that finds it held waits for that connect.
        if (mode === "request") {
            if (this.connecting && this.connectPromise) {
                await this.connectPromise;
                return;
            }
            const left = this.backoffLeftMs();
            if (left > 0) {
                throw new IntegrationError(`soulseek is reconnecting, try again in ${Math.ceil(left / 1000)}s`, "soulseek", true);
            }
        }

        // Background sleepers wake at different times (the delay carries jitter). One that finds another attempt was
        // made while it slept goes back to what that attempt left behind, a connected client or a longer backoff, and
        // does not make an attempt of its own on top of it.
        if (mode === "background") {
            for (;;) {
                if (this.connecting && this.connectPromise) {
                    await this.connectPromise;
                    return;
                }
                const attemptSeen = this.lastConnectAttempt;
                await this.waitOutBackoff();
                if (this.client && this.client.loggedIn && this.checkConnectionHealth()) {
                    return;
                }
                if (this.lastConnectAttempt === attemptSeen) break;
            }
        }

        const lockKey = SOULSEEK_LOCK_KEY;
        // 3x a connect's worst case (CONNECT_TIMEOUT + LOGIN_TIMEOUT = 20 s), and renewed while it runs
        const lockTtl = 60000;

        try {
            await distributedLock.withLock(lockKey, lockTtl, async (signal) => {
                if (!force && this.client && this.client.loggedIn) {
                    if (this.checkConnectionHealth()) {
                        return;
                    }
                }

                if (this.connecting && this.connectPromise) {
                    await this.connectPromise;
                    return;
                }

                if (this.client && !this.client.loggedIn) {
                    this.forceDisconnect();
                }

                this.connecting = true;
                this.lastConnectAttempt = Date.now();
                this.connectPromise = this.connect();

                try {
                    await this.connectPromise;
                    this.failedConnectionAttempts = 0;
                } catch (err) {
                    this.failedConnectionAttempts++;
                    sessionLog(
                        "SOULSEEK",
                        `Connection failed (attempt #${this.failedConnectionAttempts}). Next retry delay: ${Math.round(this.getReconnectDelay() / 1000)}s`,
                        "ERROR"
                    );
                    // A lost lock is what the caller needs to hear, over a connect error that may be its result.
                    if (signal.aborted) {
                        this.forceDisconnect();
                        throw signal.reason;
                    }
                    throw err;
                } finally {
                    this.connecting = false;
                    this.connectPromise = null;
                }

                // The lock was lost while connecting: another process may now be connecting as the same account, and
                // a second login would knock one of them off. Drop this one.
                if (signal.aborted) {
                    this.forceDisconnect();
                    throw signal.reason;
                }
            });
        } catch (error: any) {
            // Another process is connecting. With Redis down (LockUnavailableError) nobody can be waited for, so
            // the error goes up as it is rather than after a 30 s wait.
            if (error instanceof LockHeldError) {
                if (waited.forHolder) {
                    throw new IntegrationError("soulseek connection is busy in another process, try again", "soulseek", true);
                }
                waited.forHolder = true;
                sessionLog("SOULSEEK", "Connection already in progress - waiting for it to complete", "DEBUG");
                if ((await this.waitForConnection()) === "free") {
                    // The other process's connect is over and it may have logged in: connect() looks before it logs in.
                    await this.connectOnce(mode, waited);
                }
                return;
            }
            throw error;
        }
    }

    /** What is left, in ms, of the exponential backoff since the last connect attempt; 0 when none is running. */
    private backoffLeftMs(): number {
        const backoffDelay = this.getReconnectDelay();
        if (backoffDelay <= 0) return 0;
        const timeSinceLastAttempt = this.lastConnectAttempt > 0
            ? Date.now() - this.lastConnectAttempt
            : backoffDelay + 1;
        return Math.max(0, backoffDelay - timeSinceLastAttempt);
    }

    /** Sleeps out what is left of the exponential backoff (slskd practice) since the last connect attempt. */
    private async waitOutBackoff(): Promise<void> {
        const waitMs = this.backoffLeftMs();
        if (waitMs <= 0) return;
        sessionLog(
            "SOULSEEK",
            `Exponential backoff: waiting ${Math.round(waitMs / 1000)}s before reconnect attempt (attempt #${this.failedConnectionAttempts})`,
            "WARN"
        );
        await new Promise(resolve => setTimeout(resolve, waitMs));
    }

    // Waits while another process holds the connection lock. "connected" when this process's own connect finished or
    // its client is logged in; "free" when the lock was let go, so the caller connects itself. A connection another
    // process made is not visible here, so only the lock says when it is done.
    private async waitForConnection(maxWaitMs: number = 30000): Promise<"connected" | "free"> {
        const pollInterval = 500;
        const deadline = Date.now() + maxWaitMs;

        while (Date.now() < deadline) {
            if (this.connectPromise) {
                try {
                    await this.connectPromise;
                    return "connected";
                } catch (cause) {
                    const failed = new IntegrationError(failureReason(cause, "Soulseek"), "soulseek", true);
                    throw Object.assign(failed, { cause });
                }
            }

            if (this.client && this.client.loggedIn) {
                return "connected";
            }

            if (!(await distributedLock.isHeld(SOULSEEK_LOCK_KEY))) {
                return "free";
            }

            await new Promise(resolve => setTimeout(resolve, pollInterval));
        }

        throw new IntegrationError("Timed out waiting for Soulseek connection", "soulseek", true);
    }

    isConnected(): boolean {
        return this.client !== null && this.client.loggedIn;
    }

    /** Whether Soulseek is set up and not turned off. A settings read that fails throws, unlike `isAvailable`. */
    async isSetUp(): Promise<boolean> {
        let settings: Awaited<ReturnType<SoulseekService["getSettings"]>>;
        try {
            settings = await this.getSettings();
        } catch (error) {
            if (error instanceof IntegrationError) return false; // turned off in settings
            throw error;
        }
        return soulseekConfigured({
            soulseekMode: settings.mode,
            slskdUrl: settings.slskdUrl,
            soulseekUsername: settings.username,
            soulseekPassword: settings.password,
        });
    }

    /** How many downloads run at once: the setting, or the default when the settings cannot be read. */
    private async concurrentDownloads(): Promise<number> {
        try {
            return soulseekConcurrentDownloads(await getSystemSettings());
        } catch (err) {
            logger.debug(`[Soulseek] Could not read the settings for the download count, using ${SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT}: ${(err as Error).message}`);
            return SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT;
        }
    }

    async isAvailable(): Promise<boolean> {
        // A settings read failure counts as not configured.
        return this.isSetUp().catch((err) => {
            logger.debug(`[Soulseek] Could not read the settings, so Soulseek counts as not set up: ${err?.message ?? err}`);
            return false;
        });
    }

    async getStatus(): Promise<{
        connected: boolean;
        username: string | null;
    }> {
        try {
            const settings = await this.getSettings();
            return {
                connected: this.client !== null && this.client.loggedIn,
                username: settings.username || null,
            };
        } catch (err) {
            // A settings read failure still reports the connection, just without the username.
            logger.debug(`[Soulseek] Could not read the settings for the status: ${(err as Error).message}`);
            return {
                connected: this.client !== null && this.client.loggedIn,
                username: null,
            };
        }
    }

    /**
     * Rate-limited search that gates on the sliding window and waits through backoff.
     * Search timeout measures only network time, not rate limiter wait.
     */
    private async rateLimitedSearch(
        query: string,
        options?: { timeout?: number; onResult?: (result: FileSearchResponse) => void; signal?: AbortSignal }
    ): Promise<FileSearchResponse[]> {
        if (options?.signal?.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError');
        }
        if (this.searchRateLimiter.remaining === 0) {
            sessionLog(
                "SOULSEEK",
                `Rate limiter full (${this.searchRateLimiter.waiting} waiting), throttling search`,
                "WARN"
            );
        }
        await this.searchRateLimiter.acquire(options?.signal);
        if (options?.signal?.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError');
        }
        await this.ensureConnected("request");
        return this.client!.search(query, options ?? {});
    }

    /** Searches Soulseek for a track, waiting `timeoutMs` for peers to answer. */
    async searchTrack(
        artistName: string,
        trackTitle: string,
        albumName?: string,
        isRetry: boolean = false,
        timeoutMs: number = 15000,
        onResult?: (result: FileSearchResponse) => void,
        signal?: AbortSignal
    ): Promise<SearchTrackResult> {
        if (signal?.aborted) {
            return { found: false, bestMatch: null, allMatches: [] };
        }
        // While 'soulseek' is paused, searches return not-found without using a
        // rate-limiter slot or counting a failure.
        if (await sourcePauseController.isPaused("soulseek")) {
            sessionLog(
                "SOULSEEK",
                `[Search] Source paused; skipping "${trackTitle}" by ${artistName}`,
                "WARN",
            );
            return { found: false, bestMatch: null, allMatches: [] };
        }
        const metricsStartTime = Date.now();
        this.totalSearches++;
        const searchId = this.totalSearches;

        const recordSearch = (status: "success" | "not_found" | "failed") => {
            soulseekSearchesTotal.inc({ status });
            soulseekSearchDuration.observe((Date.now() - metricsStartTime) / 1000);
        };
        const miss = (status: "not_found" | "failed"): SearchTrackResult => {
            recordSearch(status);
            return { found: false, bestMatch: null, allMatches: [] };
        };

        // Pre-flight connection check -- fail fast before consuming rate limiter slots.
        // rateLimitedSearch also calls ensureConnected, but this avoids wasting a slot
        // when credentials are missing or the service is disabled.
        try {
            await this.ensureConnected("request");
        } catch (err: any) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Connection error: ${err.message}`,
                "ERROR"
            );
            return miss("failed");
        }

        if (!this.client) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Client not connected`,
                "ERROR"
            );
            return miss("failed");
        }

        const { searchWithStrategies } = await import("./soulseek-search-strategies");

        const searchStartTime = Date.now();

        // Inject signal into bound search function so strategies abort on cancellation
        const boundSearch = signal
            ? (query: string, opts?: any) => this.rateLimitedSearch(query, { ...opts, signal })
            : this.rateLimitedSearch.bind(this);

        try {
            const responses = await searchWithStrategies(
                boundSearch,
                artistName,
                trackTitle,
                albumName,
                timeoutMs,
                searchId,
                onResult
            );

            const searchDuration = Date.now() - searchStartTime;

            if (!responses || responses.length === 0) {
                this.consecutiveEmptySearches++;
                sessionLog(
                    "SOULSEEK",
                    `[Search #${searchId}] All strategies failed to find audio files after ${searchDuration}ms (${this.consecutiveEmptySearches}/${this.MAX_CONSECUTIVE_EMPTY} consecutive empty)`,
                    "WARN"
                );

                if (!isRetry && this.consecutiveEmptySearches >= this.MAX_CONSECUTIVE_EMPTY) {
                    return this.recoverFromSearchStreak(
                        searchId,
                        "not_found",
                        "Too many consecutive empty searches",
                        miss,
                        () => this.searchTrack(artistName, trackTitle, albumName, true, timeoutMs, onResult, signal)
                    );
                }

                return miss("not_found");
            }

            this.consecutiveEmptySearches = 0;

            const flatResults = this.flattenSearchResults(responses);

            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Found ${flatResults.length} unique results from ${responses.length} peers in ${searchDuration}ms`
            );

            const rankedMatches = await this.rankAllResults(
                flatResults,
                artistName,
                trackTitle
            );

            if (rankedMatches.length === 0) {
                sessionLog(
                    "SOULSEEK",
                    `[Search #${searchId}] No suitable match found after ranking ${flatResults.length} files`,
                    "WARN"
                );
                return miss("not_found");
            }

            const best = rankedMatches[0];
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] MATCH: ${best.filename} | ${best.quality} | ${Math.round(best.size / 1024 / 1024)}MB | User: ${best.username} | Score: ${best.score}`
            );
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Found ${rankedMatches.length} alternative sources for retry`
            );

            recordSearch("success");

            return {
                found: true,
                bestMatch: best,
                allMatches: rankedMatches,
            };
        } catch (err: any) {
            const searchDuration = Date.now() - searchStartTime;
            // A rate limit pauses only 'soulseek' and is not counted as a failure.
            if (await sourcePauseController.handleRateLimit("soulseek", err)) {
                sessionLog(
                    "SOULSEEK",
                    `[Search #${searchId}] Rate limited — 'soulseek' paused; not counted as failure`,
                    "WARN",
                );
                return miss("not_found");
            }
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Search error after ${searchDuration}ms: ${err.message}`,
                "ERROR"
            );
            this.consecutiveEmptySearches++;

            if (!isRetry && this.consecutiveEmptySearches >= this.MAX_CONSECUTIVE_EMPTY) {
                return this.recoverFromSearchStreak(
                    searchId,
                    "failed",
                    `${this.consecutiveEmptySearches} consecutive search failures`,
                    miss,
                    () => this.searchTrack(artistName, trackTitle, albumName, true, timeoutMs, onResult, signal)
                );
            }

            return miss("failed");
        }
    }

    /**
     * After MAX_CONSECUTIVE_EMPTY empty or failed searches in a row: if the connection is back the streak ends;
     * otherwise the client reconnects and `retry` runs, unless the reconnect backoff or an active download says not to.
     */
    private async recoverFromSearchStreak(
        searchId: number,
        outcome: "not_found" | "failed",
        streak: string,
        miss: (status: "not_found" | "failed") => SearchTrackResult,
        retry: () => Promise<SearchTrackResult>
    ): Promise<SearchTrackResult> {
        if (this.client?.loggedIn) {
            sessionLog("SOULSEEK", `[Search #${searchId}] Resetting streak counter (now connected)`, "DEBUG");
            this.consecutiveEmptySearches = 0;
            return miss(outcome);
        }

        const backoffDelay = this.getReconnectDelay();
        const timeSinceLastAttempt = this.lastConnectAttempt > 0
            ? Date.now() - this.lastConnectAttempt
            : backoffDelay + 1;

        if (timeSinceLastAttempt < backoffDelay) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] ${streak} but respecting backoff period (${Math.round(backoffDelay / 1000)}s)`,
                "WARN"
            );
            return miss(outcome);
        }

        if (this.activeDownloads > 0) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] ${streak} but ${this.activeDownloads} downloads active, skipping reconnect`,
                "WARN"
            );
            return miss(outcome);
        }

        sessionLog("SOULSEEK", `[Search #${searchId}] ${streak}, forcing reconnect and retry...`, "WARN");
        this.forceDisconnect();
        await new Promise(resolve => setTimeout(resolve, 100));
        return retry();
    }

    private flattenSearchResults(responses: FileSearchResponse[]): SearchResult[] {
        const seen = new Set<string>();
        const results: SearchResult[] = [];

        for (const response of responses) {
            for (const file of response.files) {
                // Create unique key: user + full path (not basename)
                // Using basename caused album files with the same name in
                // different directories to be silently dropped
                const key = `${response.username}:${file.filename}`;

                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);

                results.push({
                    user: response.username,
                    file: file.filename,
                    size: Number(file.size),
                    slots: response.slotsFree,
                    bitrate: file.attrs.get(FileAttribute.Bitrate),
                    speed: response.avgSpeed,
                });
            }
        }

        return results;
    }

    private isUserInCooldown(username: string): boolean {
        const cooldownUntil = this.userConnectionCooldowns.get(username);
        if (!cooldownUntil) return false;

        if (Date.now() >= cooldownUntil) {
            this.userConnectionCooldowns.delete(username);
            return false;
        }

        return true;
    }

    /** Closes a download's stream and takes it off the client's list; settles once the backend is done with it. */
    private async letGoOf(download: Download, client = this.client): Promise<void> {
        download.stream.destroy();
        try {
            client?.removeDownload(download);
        } catch (err) {
            // the closed stream already ends the transfer; a throw here must not hide the failure being reported
            logger.debug(`[Soulseek] Could not drop a download from the client's list: ${(err as Error)?.message ?? err}`);
        }
        await download.released;
    }

    private async recordUserFailure(username: string): Promise<void> {
        // The cooldown is in memory and set first: a database that fails must not leave the peer uncooled.
        this.userConnectionCooldowns.set(username, Date.now() + this.USER_CONNECTION_COOLDOWN);
        await this.markUserFailed(username);
    }

    /** The reason a failed transfer from a peer shows: a peer is named as the peer, never by its address. */
    private peerFailureReason(err: unknown, fault: PeerFault): string {
        const reason = failureReason(err);
        if (reason !== UNEXPECTED_FAILURE || !isPeerFault(err)) return reason;
        return PEER_FAULT_REASONS[fault] ?? UNEXPECTED_FAILURE;
    }

    private categorizeError(error: Error): {
        type: PeerFault;
        skipUser: boolean;
    } {
        // A peer's fault says what it was by its type or socket code; its message is no evidence.
        const kind = peerFaultKind(error);
        if (kind) return { type: kind, skipUser: true };

        const message = error.message.toLowerCase();

        // File errors - don't skip user (file issue, not user issue)
        if (
            message.includes("file not found") ||
            message.includes("no such file")
        ) {
            return { type: "file_not_found", skipUser: false };
        }

        // Unknown errors - be conservative, skip user
        return { type: "unknown", skipUser: true };
    }

    private async rankAllResults(
        results: SearchResult[],
        artistName: string,
        trackTitle: string
    ): Promise<TrackMatch[]> {
        // Names fold the one way (nameFold), so an artist or title in any script keeps its letters.
        const normalizedArtist = nameWords(artistName.replace(/\s*&\s*/g, " and ")).replace(/^the\s+/, "");
        const normalizedTitle = nameWords(trackTitle.replace(/\s*&\s*/g, " and ")).replace(/^\d+\s*/, "");

        const artistWords = normalizedArtist.split(/\s+/);
        const artistFirstWord = artistWords[0];
        const artistSecondWord =
            artistWords.length > 1 && artistFirstWord.length < 3
                ? artistWords[1]
                : "";
        const titleWords = normalizedTitle
            .split(/\s+/)
            .filter((w) => w.length > 2)
            .slice(0, 3);

        // Prefer active users (have upload slots) but don't require it
        // Strict filtering can cause 0 results → reconnect spam → rate limits
        const blocked = await this.blockedUsersAmong(results.map((file) => file.user));
        const availableResults = results.filter((file) => !blocked.has(file.user));

        availableResults.sort((a, b) => {
            if (a.slots !== b.slots) return b.slots ? 1 : -1; // slots true first
            return (b.speed || 0) - (a.speed || 0); // then by speed
        });

        const scored = availableResults.map((file) => {
            const filename = (file.file || "").toLowerCase();
            const normalizedFilename = nameKey(filename);
            const shortFilename = filename.split(/[/\\]/).pop() || filename;

            // Score: free upload slot +40, fast connection +15; artist exact +50 or
            // partial +35; title exact +50, all words +40, some words +25; FLAC +30,
            // MP3 320 +20, MP3 256 +10; size in range +10-15. 5 is the minimum.
            let score = 0;

            if (file.slots) score += 40;

            if (file.speed > 1000000) score += 15;
            else if (file.speed > 500000) score += 5;

            const artistNoSpaces = normalizedArtist.replace(/\s/g, "");
            if (artistNoSpaces.length > 0 && normalizedFilename.includes(artistNoSpaces)) {
                score += 50;
            } else if (
                (artistFirstWord.length >= 3 &&
                    normalizedFilename.includes(artistFirstWord)) ||
                (artistSecondWord &&
                    normalizedFilename.includes(artistSecondWord))
            ) {
                score += 35;
            }

            const titleNoSpaces = normalizedTitle.replace(/\s/g, "");
            if (
                titleNoSpaces.length > 0 &&
                normalizedFilename.includes(titleNoSpaces)
            ) {
                score += 50;
            } else if (
                titleWords.length > 0 &&
                titleWords.every((w) => normalizedFilename.includes(w))
            ) {
                score += 40;
            } else if (
                titleWords.length > 0 &&
                titleWords.some(
                    (w) => w.length > 4 && normalizedFilename.includes(w)
                )
            ) {
                score += 25;
            }

            if (filename.endsWith(".flac")) score += 30;
            else if (filename.endsWith(".mp3") && (file.bitrate || 0) >= 320)
                score += 20;
            else if (filename.endsWith(".mp3") && (file.bitrate || 0) >= 256)
                score += 10;

            const sizeMB = (file.size || 0) / 1024 / 1024;
            if (sizeMB >= 3 && sizeMB <= 100) score += 10;
            if (sizeMB >= 10 && sizeMB <= 50) score += 5;

            if (file.speed > 1000000) score += 5;

            const quality = this.getQualityFromFilename(
                file.file,
                file.bitrate
            );

            return {
                username: file.user,
                filename: shortFilename,
                fullPath: file.file,
                size: file.size,
                bitRate: file.bitrate,
                quality,
                score,
            };
        });

        // Partial matches are kept: slsk-batchdl does minimal filtering and relies on user ranking.
        return scored
            .filter((m) => m.score >= 5)
            .sort((a, b) => b.score - a.score)
            .slice(0, 20);
    }

    /** Downloads `match` to `destPath`. Aborting `signal` stops the transfer and removes its partial file. */
    public async downloadTrack(
        match: TrackMatch,
        destPath: string,
        attemptNumber: number = 0,
        skipCooldown: boolean = false,
        { signal, keep }: DownloadOptions = {}
    ): Promise<DownloadResult> {
        this.activeDownloads++;
        this.maxConcurrentDownloads = Math.max(
            this.maxConcurrentDownloads,
            this.activeDownloads
        );
        sessionLog(
            "SOULSEEK",
            `Active downloads: ${this.activeDownloads}/${this.maxConcurrentDownloads} max`
        );
        try {
            return await this.runDownload(match, destPath, attemptNumber, skipCooldown, signal, keep);
        } finally {
            this.activeDownloads--;
        }
    }

    /**
     * `downloadTrack` once one of the transfers every album, batch, retry and manual download shares is free. The
     * shared number is the setting as it is now; of reads that overlap, only the last one begun is applied.
     */
    async downloadInSlot(
        match: TrackMatch,
        destPath: string,
        attemptNumber: number,
        skipCooldown: boolean,
        options: DownloadOptions
    ): Promise<DownloadResult> {
        const thisRead = ++this.slotReads;
        const slots = await this.concurrentDownloads();
        if (thisRead === this.slotReads) this.transferSlots.concurrency = slots;
        const { signal, watch } = options;
        let taken = false;
        watch?.({ waiting: 1 });
        try {
            // No signal to the queue: on a stop it lets go of a running task at once, and frees its slot early.
            const queued = this.transferSlots.add(async () => {
                if (signal?.aborted) return cancelled();
                taken = true;
                watch?.({ waiting: -1, running: 1 });
                try {
                    return await this.downloadTrack(match, destPath, attemptNumber, skipCooldown, options);
                } finally {
                    watch?.({ running: -1 });
                }
            });
            // A stopped wait answers now and does no work at its turn; a running download is answered once its stop
            // has ended it.
            const result = await Promise.race([queued, stoppedWhileWaiting(queued, signal, () => taken)]);
            return result === STOPPED || !result ? cancelled() : result;
        } catch (err) {
            if (signal?.aborted) return cancelled();
            throw err;
        } finally {
            if (!taken) watch?.({ waiting: -1 });
        }
    }

    private async runDownload(
        match: TrackMatch,
        destPath: string,
        attemptNumber: number,
        skipCooldown: boolean,
        signal?: AbortSignal,
        keep?: DownloadOptions["keep"]
    ): Promise<DownloadResult> {
        const downloadStartTime = Date.now();
        if (signal?.aborted) return cancelled();

        const timeout =
            attemptNumber === 0
                ? this.DOWNLOAD_TIMEOUT_INITIAL
                : this.DOWNLOAD_TIMEOUT_RETRY;

        // A stop is seen at once, not after the sign-in or the peer's reply, each of which can take ~20 s.
        try {
            if (await unlessStopped(this.ensureConnected("request"), signal) === STOPPED) return cancelled();
        } catch (err: any) {
            return { success: false, error: failureReason(err, "Soulseek") };
        }

        if (signal?.aborted) return cancelled();
        if (!this.client) {
            return { success: false, error: "Not connected" };
        }

        if (!skipCooldown && this.isUserInCooldown(match.username)) {
            return { success: false, error: "User in cooldown" };
        }

        const destDir = path.dirname(destPath);
        try {
            await mkdir(destDir, { recursive: true });
        } catch (err: any) {
            sessionLog(
                "SOULSEEK",
                `Failed to create directory ${destDir}: ${err.message}`,
                "ERROR"
            );
            return {
                success: false,
                error: `Cannot create destination directory: ${failureReason(err, "Soulseek")}`,
                ...diskFaultOf(err),
            };
        }

        if (signal?.aborted) return cancelled();

        sessionLog(
            "SOULSEEK",
            `Downloading from ${match.username}: ${match.filename} -> ${destPath}`
        );

        // Set once the client has handed the download over, so a throw after that point can let go of it.
        let opened: Download | undefined;
        try {
            const client = this.client;
            const pendingDownload = client.download(match.username, match.fullPath);
            const download = await unlessStopped(pendingDownload, signal);
            if (download === STOPPED) {
                // `unlessStopped` stopped waiting, but the client may still hand the download over: `letGoOf`
                // closes it when it arrives, which cancels what the client asked the peer or slskd for. The stop
                // does not wait for that.
                pendingDownload.then((late) => this.letGoOf(late, client)).catch((err) => logger.debug(`[Soulseek] Could not let go of a stopped download: ${err?.message ?? err}`));
                return cancelled();
            }
            opened = download;

            // The file is written beside its destination and moved in once whole, so a failed try never
            // touches a good file already at the destination.
            // Its name is its own, so two tries at one destination never share (or delete) each other's file.
            // It is hidden and short, so a long destination name never makes it too long for the file system.
            const partPath = path.join(path.dirname(destPath), `.${randomUUID()}.part`);
            const writeStream = fs.createWriteStream(partPath);

            const result = await new Promise<DownloadResult>(
                (resolve) => {
                    let resolved = false;

                    const writeStreamClosed = async () => {
                        if (!writeStream.closed) {
                            await new Promise<void>((done) =>
                                writeStream.once("close", () => done())
                            );
                        }
                    };

                    // Every failure path ends here: a write stream destroyed while it is still opening
                    // creates its file just before it closes, so the partial file is removed only once
                    // the stream has closed.
                    const removePartialFile = async () => {
                        writeStream.destroy();
                        await writeStreamClosed();
                        try {
                            await fs.promises.rm(partPath, { force: true });
                        } catch (err) {
                            // The download's own outcome stands; the hourly sweep clears what is left under Singles.
                            logger.debug(`[Soulseek] Could not remove ${partPath}: ${(err as Error).message}`);
                        }
                    };

                    // Lets go of a download that failed: off the client's list, its stream closed, its file gone, and
                    // its slot held until the backend holds nothing more of it.
                    const abandon = async () => {
                        await Promise.all([this.letGoOf(download), removePartialFile()]);
                    };

                    // Every ending of the download goes through here. The first one claims the download and
                    // stops the timer, so later events are ignored; and whatever its work throws still
                    // settles the promise with a failure, since nothing else would once the timer is off.
                    const finish = async (work: () => Promise<DownloadResult>) => {
                        if (resolved) return;
                        clearTimeout(timeoutId);
                        signal?.removeEventListener("abort", onAbort);
                        resolved = true;
                        let result: DownloadResult;
                        try {
                            result = await work();
                        } catch (err: any) {
                            result = { success: false, error: failureReason(err, "Soulseek"), ...diskFaultOf(err) };
                            try {
                                sessionLog(
                                    "SOULSEEK",
                                    `Download ${match.filename} ended with an error: ${err?.message ?? String(err)}`,
                                    "ERROR"
                                );
                                await abandon();
                            } catch {
                                // the failure is still reported below
                            }
                        }
                        resolve(result);
                    };

                    const onTimeout = () =>
                        void finish(async () => {
                            sessionLog(
                                "SOULSEEK",
                                `Download timed out after ${timeout / 1000}s: ${match.filename}`,
                                "WARN"
                            );
                            // A stream the peer has already ended got everything: only this machine's file
                            // was slow to finish, so the peer is not blamed.
                            if (!download.stream.writableEnded) {
                                await this.recordUserFailure(match.username);
                            }
                            await abandon();
                            return { success: false, error: "Download timed out" };
                        });

                    // The timeout runs only while the client is not holding the download back for its turn to ask:
                    // that wait is the client's own, and the peer has not been asked yet.
                    let timeoutId: NodeJS.Timeout | undefined;
                    let timeLeft = timeout;
                    let armedAt = 0;
                    const arm = () => {
                        armedAt = Date.now();
                        timeoutId = setTimeout(onTimeout, timeLeft);
                    };
                    const onTurn = (waiting: boolean) => {
                        if (resolved) return;
                        if (!waiting) {
                            if (!armedAt) arm();
                        } else if (armedAt) {
                            clearTimeout(timeoutId);
                            timeLeft -= Date.now() - armedAt;
                            armedAt = 0;
                        }
                    };
                    download.events.on("turn", onTurn);
                    if (!download.waitingForTurn) arm();

                    // Declared before `finish` can run, which removes it.
                    function onAbort() {
                        void finish(async () => {
                            sessionLog("SOULSEEK", `Download stopped: ${match.filename}`);
                            await abandon();
                            return cancelled();
                        });
                    }

                    try {
                        // First, so that an error on the file is never left without a listener.
                        writeStream.on("error", (err: NodeJS.ErrnoException) => {
                            void finish(async () => {
                                sessionLog(
                                    "SOULSEEK",
                                    `Write stream error: ${err.message}`,
                                    "ERROR"
                                );
                                // A write stream fails on this machine's file system (full disk, no permission,
                                // read-only, a folder in the way), so the peer is not put on cooldown.
                                await abandon();
                                return {
                                    success: false,
                                    error: `Write error: ${failureReason(err, "Soulseek")}`,
                                    ...diskFaultOf(err),
                                };
                            });
                        });

                        download.stream.pipe(writeStream);

                        download.events.on("complete", async () => {
                            if (resolved) return;
                            // The peer's last byte is in, not yet on disk: success waits for the write stream to
                            // close. A write error before then fails the download (its handler runs first), and
                            // the timeout stays armed meanwhile.
                            await writeStreamClosed();
                            void finish(async () => {
                                // The p2p reader has dropped it already; the slskd client's stream ending on its
                                // own has not, and the stuck-download sweep would find it later.
                                this.client?.removeDownload(download);

                                let stats: fs.Stats;
                                try {
                                    stats = await fs.promises.stat(partPath);
                                } catch (err: any) {
                                    if (err?.code !== "ENOENT") throw err;
                                    sessionLog(
                                        "SOULSEEK",
                                        "File not found after download",
                                        "ERROR"
                                    );
                                    return { success: false, error: "File not written" };
                                }
                                // A file shorter or longer than what arrived was not written whole.
                                if (BigInt(stats.size) !== download.receivedBytes) {
                                    sessionLog(
                                        "SOULSEEK",
                                        `Size mismatch after download: ${stats.size} bytes on disk, ${download.receivedBytes} transferred`,
                                        "ERROR"
                                    );
                                    await removePartialFile();
                                    return {
                                        success: false,
                                        error: `File on disk is ${stats.size} bytes, but ${download.receivedBytes} were transferred`,
                                    };
                                }
                                // A stop that came while the last bytes landed, or during a read below, still wins.
                                const stopped = async () => {
                                    if (!signal?.aborted) return false;
                                    await removePartialFile();
                                    return true;
                                };
                                if (await stopped()) return cancelled();
                                const kept = keep ? await keep() : false;
                                if (await stopped()) return cancelled();
                                if (kept) {
                                    await removePartialFile();
                                    sessionLog("SOULSEEK", `Kept the file already at ${destPath}; dropped the download`);
                                    return { success: true };
                                }
                                // Anything but a sure "nothing there" counts as there, so cleanup never removes it.
                                const replaced = await fs.promises.lstat(destPath).then(
                                    () => true,
                                    (err: NodeJS.ErrnoException) => err.code !== "ENOENT"
                                );
                                if (await stopped()) return cancelled();
                                try {
                                    await fs.promises.rename(partPath, destPath);
                                } catch (err: any) {
                                    throw Object.assign(
                                        new IntegrationError(
                                            `Cannot move the download into place: ${failureReason(err, "Soulseek")}`,
                                            "soulseek"
                                        ),
                                        { code: err.code }
                                    );
                                }
                                // A stop that came during the move still wins, unless the file replaced one: that
                                // one is gone either way, so the new file stays.
                                if (signal?.aborted && !replaced) {
                                    try {
                                        await fs.promises.rm(destPath, { force: true });
                                    } catch (err) {
                                        logger.warn(`[Soulseek] Could not remove ${destPath} after a stop: ${(err as Error).message}`);
                                    }
                                    return cancelled();
                                }
                                sessionLog(
                                    "SOULSEEK",
                                    `Downloaded: ${match.filename} (${Math.round(stats.size / 1024)}KB)`
                                );
                                return {
                                    success: true,
                                    landed: { dev: stats.dev, ino: stats.ino },
                                    ...(replaced && { replaced: true as const }),
                                };
                            });
                        });

                        download.events.on("error", (err: any) => {
                            void finish(async () => {
                                sessionLog(
                                    "SOULSEEK",
                                    `Download ${download.filename} errored: ${err?.message ?? err}`,
                                    "ERROR"
                                );
                                await abandon();
                                const fault = err instanceof Error ? this.categorizeError(err).type : "unknown";
                                return { success: false, error: this.peerFailureReason(err, fault) };
                            });
                        });

                        const onStreamError = (err: Error) =>
                            finish(async () => {
                                const errorInfo = this.categorizeError(err);
                                sessionLog(
                                    "SOULSEEK",
                                    `Download failed (${errorInfo.type}): ${err.message}`,
                                    "ERROR"
                                );
                                if (errorInfo.skipUser) {
                                    await this.recordUserFailure(match.username);
                                }
                                await abandon();
                                return { success: false, error: this.peerFailureReason(err, errorInfo.type) };
                            });
                        download.stream.on("error", (err) => void onStreamError(err));
                        // A stream closed with neither an end nor an error was let go of by its client (its
                        // connection dropped), so it fails at once and the peer is not blamed. An errored
                        // close is the error handler's: the error comes first and `finish` takes one claim.
                        const onClosedBare = () => {
                            if (download.stream.readableEnded) return;
                            void finish(async () => {
                                sessionLog("SOULSEEK", `Download cut off by the client: ${match.filename}`, "WARN");
                                await abandon();
                                return { success: false, error: "The Soulseek connection closed before the download finished" };
                            });
                        };
                        download.stream.on("close", onClosedBare);
                        // An error the stream raised before this listener (a denial) is handled like a live one.
                        if (download.streamError) void onStreamError(download.streamError);
                        else if (download.stream.closed) onClosedBare();
                        if (signal?.aborted) onAbort();
                        else signal?.addEventListener("abort", onAbort, { once: true });
                    } catch (err) {
                        // Setting the listeners up threw: end the download like any other failure.
                        void finish(async () => {
                            throw err;
                        });
                    }
                }
            );

            const duration = (Date.now() - downloadStartTime) / 1000;
            const status = result.success ? 'success' : 'failed';
            // A download its caller stopped neither succeeded nor failed.
            if (result.success || !signal?.aborted) this.recordDownloadMetrics(status, duration);

            return result;
        } catch (err: any) {
            // A throw after the client handed the download over leaves it listed and its stream open.
            if (opened) await this.letGoOf(opened);
            const errorInfo = this.categorizeError(err);
            sessionLog(
                "SOULSEEK",
                `Download setup error (${errorInfo.type}): ${err.message}`,
                "ERROR"
            );
            // No handles left, no permission, a full disk: this machine's fault, not the peer's.
            if (errorInfo.skipUser && !LOCAL_FAULT_CODES.has(err.code ?? "")) {
                await this.recordUserFailure(match.username);
            }

            const duration = (Date.now() - downloadStartTime) / 1000;
            this.recordDownloadMetrics('failed', duration);

            return {
                success: false,
                error: this.peerFailureReason(err, errorInfo.type),
                ...diskFaultOf(err),
            };
        }
    }

    /**
     * Removes the `.part` files a crash or kill left under `<music folder>/Singles`, where downloads are written.
     * Best-effort: what cannot be removed stays for the next sweep. A folder is walked at most once an hour.
     */
    async sweepStalePartFiles(musicPath: string): Promise<void> {
        let root: string;
        try {
            root = pathInMusicFolder(musicPath, "Singles");
        } catch (err) {
            logger.debug(`[Soulseek] Not sweeping partial files: ${(err as Error).message}`);
            return;
        }
        const last = this.partSweeps.get(root);
        if (last && Date.now() - last.at < PART_SWEEP_INTERVAL_MS) return last.sweep;
        const sweep = (async () => {
            const cutoff = Date.now() - STALE_PART_AGE_MS;
            const pending = [root];
            for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
                try {
                    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
                        const file = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            pending.push(file);
                        } else if (entry.isFile() && OWN_PART_NAME.test(entry.name)) {
                            await removeOwnPartFile(file, cutoff);
                        }
                    }
                } catch (err) {
                    // A folder that is missing (nothing downloaded yet) or unreadable: nothing to sweep here.
                    logger.debug(`[Soulseek] Could not sweep ${dir}: ${(err as Error).message}`);
                }
            }
        })();
        this.partSweeps.set(root, { at: Date.now(), sweep });
        return sweep;
    }

    /**
     * Removes the partial files a download wrote directly in `dir`: any, or only those last written before
     * `writtenBefore`, which spares a download running now. A missing or unreadable folder is skipped.
     */
    async removePartFilesIn(dir: string, writtenBefore?: Date): Promise<void> {
        const names = await fs.promises.readdir(dir).catch((err: Error) => {
            logger.debug(`[Soulseek] Could not read ${dir} for partial files: ${err.message}`);
            return [] as string[];
        });
        for (const name of names.filter((n) => OWN_PART_NAME.test(n))) await removeOwnPartFile(path.join(dir, name), writtenBefore?.getTime());
    }

    /** A metrics failure must never turn a finished download into a failed one, or escape the caller. */
    private recordDownloadMetrics(status: "success" | "failed", seconds: number): void {
        try {
            soulseekDownloadsTotal.inc({ status });
            soulseekDownloadDuration.observe({ status }, seconds);
        } catch (err) {
            sessionLog("SOULSEEK", `Download metrics not recorded: ${(err as Error).message}`, "WARN");
        }
    }

    /** Tries the matches in order, at most `MAX_DOWNLOAD_RETRIES`, until one downloads into the Singles folder. */
    async downloadBestMatch(
        artistName: string,
        trackTitle: string,
        albumName: string,
        allMatches: TrackMatch[],
        musicPath: string
    ): Promise<{ success: boolean; filePath?: string; error?: string }> {
        if (allMatches.length === 0) {
            return { success: false, error: "No matches provided" };
        }
        return this.downloadWithRetry(artistName, trackTitle, albumName, allMatches, musicPath);
    }

    /**
     * `files` are the songs this run put where no file was. A song written over a file already there is counted but
     * not listed, so the cleanup of a short attempt never removes a file the library held.
     */
    async searchAndDownloadAlbum(
        artistName: string,
        albumName: string,
        tracks: Array<{ title: string; position?: number }>,
        musicPath: string,
        signal?: AbortSignal,
        watch?: TransferWatch
    ): Promise<{ successful: number; failed: number; files: string[]; errors: string[] }> {
        const results = { successful: 0, failed: 0, files: [] as string[], errors: [] as string[] };

        if (signal?.aborted || tracks.length === 0) {
            return results;
        }

        await this.sweepStalePartFiles(musicPath);

        const { prepareArtistForSearch, titleFileScore, titleMatchKey } = await import("./soulseek-search-strategies");
        const { stripAlbumEdition, canonicalizeVariousArtists, VARIOUS_ARTISTS_CANONICAL } = await import("../utils/artistNormalization");

        // Album-level search (1-2 network calls)
        const isVA = canonicalizeVariousArtists(artistName) === VARIOUS_ARTISTS_CANONICAL;
        const normalizedAlbum = stripAlbumEdition(albumName);
        const query = isVA
            ? normalizedAlbum
            : `${prepareArtistForSearch(artistName)} ${normalizedAlbum}`;

        sessionLog("SOULSEEK", `[Album Search] "${query}" (${tracks.length} tracks, VA=${isVA})`);

        // Songs of the album run as many at once as the setting says, whether found as a folder or song by song.
        const concurrency = await this.concurrentDownloads();

        const searchPerSong = () =>
            this.searchAndDownloadBatch(
                tracks.map(t => ({ artist: artistName, title: t.title, album: albumName })),
                musicPath,
                signal,
                concurrency,
                watch
            );

        const audioExtensions = [".flac", ".mp3", ".m4a", ".ogg", ".opus", ".wav", ".aac"];

        const countAudioFiles = (resps: FileSearchResponse[]): number => {
            let count = 0;
            for (const r of resps) {
                for (const f of r.files) {
                    if (audioExtensions.some(ext => f.filename.toLowerCase().endsWith(ext))) {
                        count++;
                    }
                }
            }
            return count;
        };

        // Rate-limited searches with reduced timeouts (8s primary, 6s fallback) per slsk-batchdl/Soularr practice
        let responses: FileSearchResponse[];
        let audioCount: number;
        try {
            responses = await this.rateLimitedSearch(query, { timeout: 8000, signal });
            audioCount = countAudioFiles(responses);

            if (audioCount === 0 && !isVA) {
                sessionLog("SOULSEEK", `[Album Search] Primary query returned 0 audio files, trying album-only fallback`);
                responses = await this.rateLimitedSearch(normalizedAlbum, { timeout: 6000, signal });
                audioCount = countAudioFiles(responses);
            }
        } catch (err: any) {
            if (err?.name === 'AbortError') throw err;
            sessionLog("SOULSEEK", `[Album Search] Search failed: ${err.message}, falling back to per-track`, "WARN");
            return searchPerSong();
        }

        if (audioCount === 0) {
            sessionLog("SOULSEEK", `[Album Search] No audio results, falling back to per-track batch search`);
            return searchPerSong();
        }

        // Group results by user and parent directory
        const flatResults = this.flattenSearchResults(responses);

        const blocked = await this.blockedUsersAmong(flatResults.map((r) => r.user));
        const audioResults = flatResults
            .filter((r) => !blocked.has(r.user))
            .filter(r => audioExtensions.some(ext => r.file.toLowerCase().endsWith(ext)));

        const groups = new Map<string, SearchResult[]>();
        for (const result of audioResults) {
            const parts = result.file.replace(/\\/g, "/").split("/");
            parts.pop();
            const parentDir = parts.join("/");
            const key = `${result.user}|||${parentDir}`;
            if (!groups.has(key)) {
                groups.set(key, []);
            }
            groups.get(key)!.push(result);
        }

        // Merge multi-disc groups (CD1/CD2/Disc1/Disc2) from same user
        const discPattern = /[\/\\](cd\s*\d+|disc\s*\d+|disk\s*\d+|d\d+)$/i;
        const mergedKeys = new Set<string>();
        for (const [key] of groups) {
            const [username, dir] = key.split("|||");
            if (discPattern.test(dir)) {
                const parentDir = dir.replace(discPattern, "");
                if (!mergedKeys.has(key)) {
                    for (const [otherKey, otherFiles] of groups) {
                        if (otherKey === key) continue;
                        const [otherUser, otherDir] = otherKey.split("|||");
                        if (otherUser === username && discPattern.test(otherDir)) {
                            const otherParent = otherDir.replace(discPattern, "");
                            if (otherParent === parentDir) {
                                // Merge into this group
                                const currentFiles = groups.get(key) || [];
                                currentFiles.push(...otherFiles);
                                groups.set(key, currentFiles);
                                groups.delete(otherKey);
                                mergedKeys.add(otherKey);
                            }
                        }
                    }
                }
            }
        }

        const minGroupSize = Math.min(2, tracks.length);
        for (const [key, files] of groups) {
            if (files.length < minGroupSize) {
                groups.delete(key);
            }
        }

        if (groups.size === 0) {
            sessionLog("SOULSEEK", `[Album Search] No directory groups with ${minGroupSize}+ files, falling back to per-track`);
            return searchPerSong();
        }

        sessionLog("SOULSEEK", `[Album Search] Found ${groups.size} directory groups from ${audioResults.length} audio files`);

        // Match track titles to filenames in each group
        const stripTrackNumber = (name: string): string =>
            name.replace(/^\d{1,3}\s*[-._)\s]\s*/, "");

        const filenameBase = (filePath: string): string => {
            const name = filePath.replace(/\\/g, "/").split("/").pop() || filePath;
            return name.replace(/\.[^.]+$/, "");
        };

        type GroupScore = {
            key: string;
            matchRatio: number;
            matchedTracks: Map<number, SearchResult>;
            unmatchedIndices: number[];
            qualityBonus: number;
            slotsBonus: number;
            speedBonus: number;
            totalScore: number;
        };

        const scoredGroups: GroupScore[] = [];
        const trackKeys = tracks.map((t) => titleMatchKey(t.title));

        for (const [key, files] of groups) {
            const fileInfos = files.map(f => {
                const base = filenameBase(f.file);
                let stripped = stripTrackNumber(base);
                // For VA compilations, strip "Artist - " prefix from filenames
                if (isVA) {
                    const dashIdx = stripped.indexOf(" - ");
                    if (dashIdx > 0) {
                        stripped = stripped.substring(dashIdx + 3);
                    }
                }
                return { file: f, base, stripped, key: titleMatchKey(stripped) };
            });

            type MatchCandidate = { trackIdx: number; fileIdx: number; score: number };
            const candidates: MatchCandidate[] = [];

            for (let ti = 0; ti < tracks.length; ti++) {
                for (let fi = 0; fi < fileInfos.length; fi++) {
                    const score = titleFileScore(trackKeys[ti], fileInfos[fi].key);
                    if (score >= 0.5) {
                        candidates.push({ trackIdx: ti, fileIdx: fi, score });
                    }
                }
            }

            candidates.sort((a, b) => b.score - a.score);
            const usedTracks = new Set<number>();
            const usedFiles = new Set<number>();
            const matchedTracks = new Map<number, SearchResult>();

            for (const c of candidates) {
                if (usedTracks.has(c.trackIdx) || usedFiles.has(c.fileIdx)) continue;
                usedTracks.add(c.trackIdx);
                usedFiles.add(c.fileIdx);
                matchedTracks.set(c.trackIdx, fileInfos[c.fileIdx].file);
            }

            const matchRatio = matchedTracks.size / tracks.length;
            const unmatchedIndices = tracks
                .map((_, i) => i)
                .filter(i => !matchedTracks.has(i));

            let qualityBonus = 0;
            for (const f of files) {
                const lower = f.file.toLowerCase();
                if (lower.endsWith(".flac")) qualityBonus += 3;
                else if (lower.endsWith(".mp3") && (f.bitrate || 0) >= 320) qualityBonus += 2;
                else if (lower.endsWith(".mp3") && (f.bitrate || 0) >= 256) qualityBonus += 1;
            }

            const slotsBonus = files.some(f => f.slots) ? 10 : 0;
            const speedBonus = Math.min(files[0]?.speed || 0, 10000000) / 1000000;
            const totalScore = matchRatio * 100 + qualityBonus + slotsBonus + speedBonus;

            scoredGroups.push({
                key,
                matchRatio,
                matchedTracks,
                unmatchedIndices,
                qualityBonus,
                slotsBonus,
                speedBonus,
                totalScore,
            });
        }

        scoredGroups.sort((a, b) => b.totalScore - a.totalScore);

        // Try multiple groups (top 3) before falling back to per-track
        const groupsToTry = scoredGroups.filter(g => g.matchRatio >= 0.3).slice(0, 3);

        if (groupsToTry.length === 0) {
            const best = scoredGroups[0];
            sessionLog("SOULSEEK", `[Album Search] Best group only ${Math.round(best.matchRatio * 100)}% match, falling back to per-track`);
            return searchPerSong();
        }

        // Download from the best groups, trying the next on failure
        const downloadedTrackIndices = new Set<number>();
        // Set by the first download that finds the disk full or read-only: no other track or peer can do better.
        let diskFault: string | undefined;

        // Where each song of this run is written. Two songs of one title (an intro on each disc) get "(2)", "(3)"
        // before the extension, so one never writes over the other; a name is let go when its download fails.
        const claimedPaths = new Set<string>();
        const claimPath = async (title: string, ext: string): Promise<string> => {
            for (let n = 1; ; n++) {
                const destPath = await singlesPath(musicPath, artistName, albumName, n === 1 ? title + ext : `${title} (${n})${ext}`);
                if (!claimedPaths.has(placeKey(destPath))) {
                    claimedPaths.add(placeKey(destPath));
                    return destPath;
                }
            }
        };

        for (let gi = 0; gi < groupsToTry.length; gi++) {
            if (signal?.aborted) break;
            const group = groupsToTry[gi];
            const username = group.key.split("|||")[0];

            sessionLog(
                "SOULSEEK",
                `[Album Search] Trying group ${gi + 1}/${groupsToTry.length}: ${username} | ` +
                `match=${Math.round(group.matchRatio * 100)}% (${group.matchedTracks.size}/${tracks.length}) | ` +
                `score=${group.totalScore.toFixed(1)}`
            );

            // Only download tracks not yet successfully downloaded
            const tracksToDownload = new Map<number, SearchResult>();
            for (const [trackIdx, file] of group.matchedTracks) {
                if (!downloadedTrackIndices.has(trackIdx)) {
                    tracksToDownload.set(trackIdx, file);
                }
            }

            if (tracksToDownload.size === 0) continue;

            const downloadQueue = new PQueue({ concurrency });
            let groupFailures = 0;

            const onAbort = () => { downloadQueue.clear(); };
            signal?.addEventListener('abort', onAbort, { once: true });

            let downloadSettled: PromiseSettledResult<void>[];
            try {
                const downloadPromises = Array.from(tracksToDownload.entries()).map(([trackIdx, file]) =>
                    downloadQueue.add(async () => {
                        if (signal?.aborted || diskFault) return;

                        const track = tracks[trackIdx];
                        const destPath = await claimPath(track.title, path.extname(file.file));
                        let landed = false;
                        try {
                            const match: TrackMatch = {
                                username: file.user,
                                filename: file.file.replace(/\\/g, "/").split("/").pop() || file.file,
                                fullPath: file.file,
                                size: file.size,
                                bitRate: file.bitrate,
                                quality: this.getQualityFromFilename(file.file, file.bitrate),
                                score: 100,
                            };

                            const downloadResult = await this.downloadInSlot(match, destPath, 0, true, { signal, watch });
                            if (downloadResult.success) {
                                landed = true;
                                results.successful++;
                                if (!downloadResult.replaced) results.files.push(destPath);
                                downloadedTrackIndices.add(trackIdx);
                            } else if (signal?.aborted) {
                                // Stopped, not failed: `downloadTrack` has already cancelled the transfer,
                                // and the peer did nothing wrong.
                                return;
                            } else {
                                groupFailures++;
                                if (downloadResult.diskFault) diskFault ??= downloadResult.error ?? "disk fault";
                                results.errors.push(`${track.title}: ${downloadResult.error || "download failed"} (user: ${username})`);
                                sessionLog("SOULSEEK", `[Album Search] Download failed for "${track.title}" from ${username}: ${downloadResult.error}`, "WARN");
                            }
                        } finally {
                            if (!landed) claimedPaths.delete(placeKey(destPath));
                        }
                    }, signal ? { signal } : {})
                );

                downloadSettled = await Promise.allSettled(downloadPromises);
            } finally {
                signal?.removeEventListener('abort', onAbort);
            }
            for (const result of downloadSettled) {
                if (result.status === "rejected") {
                    groupFailures++;
                    sessionLog("SOULSEEK", `[Album Search] Download promise rejected: ${result.reason}`, "ERROR");
                }
            }

            // If this group got all remaining tracks, stop trying groups
            if (downloadedTrackIndices.size >= tracks.length) {
                break;
            }

            if (diskFault) break;

            // If most downloads from this group failed, user is likely offline -- try next group
            if (groupFailures > 0 && groupFailures >= tracksToDownload.size * 0.5) {
                sessionLog("SOULSEEK", `[Album Search] Group ${gi + 1} had ${groupFailures}/${tracksToDownload.size} failures, trying next group`);
            }
        }

        // Per-track fallback for tracks still not downloaded
        const missingIndices = tracks
            .map((_, i) => i)
            .filter(i => !downloadedTrackIndices.has(i));

        if (diskFault) {
            // The per-track fallback would meet the same disk, track after track.
            results.failed += missingIndices.length;
            results.errors.push(diskFaultMessage(diskFault));
        } else if (missingIndices.length > 0) {
            sessionLog(
                "SOULSEEK",
                `[Album Search] ${missingIndices.length} tracks need per-track fallback`
            );

            const fallbackTracks = missingIndices.map(i => ({
                artist: artistName,
                title: tracks[i].title,
                album: albumName,
            }));

            const fallbackResult = await this.searchAndDownloadBatch(fallbackTracks, musicPath, signal, concurrency, watch);
            results.successful += fallbackResult.successful;
            results.failed += fallbackResult.failed;
            results.files.push(...fallbackResult.files);
            results.errors.push(...fallbackResult.errors);
        }

        sessionLog(
            "SOULSEEK",
            `[Album Search] Complete: ${results.successful}/${tracks.length} tracks downloaded`
        );

        return results;
    }

    /**
     * `files` are listed as for `searchAndDownloadAlbum`: only songs put where no file was. `outcomes` holds one entry
     * per input track, in input order, so a caller never reads a track's fate out of `errors`.
     */
    async searchAndDownloadBatch(
        tracks: Array<{ artist: string; title: string; album: string }>,
        musicPath: string,
        signal?: AbortSignal,
        concurrency?: number,
        watch?: TransferWatch
    ): Promise<{
        successful: number;
        failed: number;
        files: string[];
        errors: string[];
        outcomes: TrackOutcome[];
    }> {
        const results: {
            successful: number;
            failed: number;
            files: string[];
            errors: string[];
            outcomes: TrackOutcome[];
        } = {
            successful: 0,
            failed: 0,
            files: [],
            errors: [],
            outcomes: tracks.map(() => ({ downloaded: false, error: "Not attempted" })),
        };

        if (signal?.aborted) return results;

        // One place for a track's failure, so `failed`, `errors` and `outcomes` never disagree.
        const fail = (index: number, reason: string, track?: { artist: string; title: string }) => {
            results.failed++;
            results.errors.push(track ? `${track.artist} - ${track.title}: ${reason}` : reason);
            results.outcomes[index] = { downloaded: false, error: reason };
        };

        await this.sweepStalePartFiles(musicPath);

        const atOnce = concurrency ?? (await this.concurrentDownloads());
        const downloadQueue = new PQueue({ concurrency: atOnce });
        const searchQueue = new PQueue({ concurrency: atOnce });

        sessionLog(
            "SOULSEEK",
            `Searching for ${tracks.length} tracks with concurrency ${atOnce}...`
        );
        const searchPromises = tracks.map((track) =>
            searchQueue.add(() =>
                this.searchTrack(track.artist, track.title, track.album, false, 15000, undefined, signal).then((result) => ({
                    track,
                    result,
                })),
                signal ? { signal } : {}
            )
        );
        const searchSettled = await Promise.allSettled(searchPromises);
        const searchResults: Array<{ index: number; track: typeof tracks[0]; result: SearchTrackResult }> = [];
        searchSettled.forEach((settled, index) => {
            if (settled.status === "fulfilled" && settled.value) {
                searchResults.push({ index, ...settled.value });
            } else if (settled.status === "rejected") {
                fail(index, `Search rejected: ${settled.reason}`);
                sessionLog("SOULSEEK", `Batch search promise rejected: ${settled.reason}`, "ERROR");
            }
        });

        const tracksWithMatches = searchResults.filter(
            (r) => r.result.found && r.result.allMatches.length > 0
        );
        sessionLog(
            "SOULSEEK",
            `Found matches for ${tracksWithMatches.length}/${tracks.length} tracks, downloading with concurrency ${atOnce}...`
        );

        const noMatchTracks = searchResults.filter(
            (r) => !r.result.found || r.result.allMatches.length === 0
        );
        for (const { index, track } of noMatchTracks) {
            fail(index, "No match found on Soulseek", track);
        }

        const downloadPromises = tracksWithMatches.map(({ index, track, result }) =>
            downloadQueue.add(async () => {
                const downloadResult = await this.downloadWithRetry(
                    track.artist,
                    track.title,
                    track.album,
                    result.allMatches,
                    musicPath,
                    signal,
                    watch
                );
                if (downloadResult.success && downloadResult.filePath) {
                    results.successful++;
                    results.outcomes[index] = { downloaded: true };
                    if (!downloadResult.replaced) results.files.push(downloadResult.filePath);
                } else {
                    const reason = downloadResult.error || "Unknown error";
                    fail(index, reason, track);
                }
            }, signal ? { signal } : {})
        );

        const downloadSettled = await Promise.allSettled(downloadPromises);
        downloadSettled.forEach((settled, i) => {
            if (settled.status === "rejected") {
                fail(tracksWithMatches[i].index, `Download rejected: ${settled.reason}`);
                sessionLog("SOULSEEK", `Batch download promise rejected: ${settled.reason}`, "ERROR");
            }
        });

        sessionLog(
            "SOULSEEK",
            `Batch complete: ${results.successful} succeeded, ${results.failed} failed`
        );

        // The stop rejects a running download's task at once; the task later records the end `downloadTrack` gives
        // its cancelled transfer. The answer is what was true when the batch returned.
        return {
            ...results,
            files: [...results.files],
            errors: [...results.errors],
            outcomes: results.outcomes.map((outcome) => ({ ...outcome })),
        };
    }

    private async downloadWithRetry(
        artistName: string,
        trackTitle: string,
        albumName: string,
        allMatches: TrackMatch[],
        musicPath: string,
        signal?: AbortSignal,
        watch?: TransferWatch
    ): Promise<{ success: boolean; filePath?: string; replaced?: true; error?: string }> {
        const errors: string[] = [];
        const matchesToTry = allMatches.slice(0, this.MAX_DOWNLOAD_RETRIES);
        const stopped = { success: false, error: 'Import cancelled' };

        const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

        for (let attempt = 0; attempt < matchesToTry.length; attempt++) {
            if (signal?.aborted) return stopped;
            const match = matchesToTry[attempt];

            sessionLog(
                "SOULSEEK",
                `[${artistName} - ${trackTitle}] Attempt ${attempt + 1}/${matchesToTry.length}: Trying ${match.username}`
            );

            const destPath = await singlesPath(musicPath, artistName, albumName, match.filename);

            const result = await this.downloadInSlot(match, destPath, attempt, false, { signal, watch });
            if (result.success) {
                if (attempt > 0) {
                    sessionLog(
                        "SOULSEEK",
                        `[${artistName} - ${trackTitle}] Success on attempt ${attempt + 1}`
                    );
                }
                return { success: true, filePath: destPath, ...(result.replaced && { replaced: true as const }) };
            }

            // A stop is not a peer's failure: no other source is tried and no pause is waited out.
            if (signal?.aborted) return stopped;

            sessionLog(
                "SOULSEEK",
                `[${artistName} - ${trackTitle}] Attempt ${attempt + 1} failed: ${result.error}`,
                "WARN"
            );
            errors.push(`${match.username}: ${result.error}`);

            // A full or read-only disk fails every peer the same way: stop here and say so.
            if (result.diskFault) {
                return { success: false, error: diskFaultMessage(result.error) };
            }

            if (attempt < matchesToTry.length - 1) {
                const delayMs = attempt < 3 ? 1000 : Math.pow(2, attempt - 2) * 1000;
                sessionLog(
                    "SOULSEEK",
                    `[${artistName} - ${trackTitle}] Waiting ${delayMs}ms before next attempt...`
                );
                await delay(delayMs);
            }
        }

        sessionLog(
            "SOULSEEK",
            `[${artistName} - ${trackTitle}] All ${matchesToTry.length} attempts failed`,
            "ERROR"
        );
        return { success: false, error: `All ${matchesToTry.length} attempts failed: ${errors.join("; ")}` };
    }

    private getQualityFromFilename(filename: string, bitRate?: number): string {
        const lowerFilename = filename.toLowerCase();
        if (lowerFilename.endsWith(".flac")) return "FLAC";
        if (lowerFilename.endsWith(".wav")) return "WAV";
        if (lowerFilename.endsWith(".mp3")) {
            if (bitRate && bitRate >= 320) return "MP3 320";
            if (bitRate && bitRate >= 256) return "MP3 256";
            if (bitRate && bitRate >= 192) return "MP3 192";
            return "MP3";
        }
        if (lowerFilename.endsWith(".m4a") || lowerFilename.endsWith(".aac"))
            return "AAC";
        if (lowerFilename.endsWith(".ogg")) return "OGG";
        if (lowerFilename.endsWith(".opus")) return "OPUS";
        return "Unknown";
    }

    disconnect(): void {
        if (this.cooldownCleanupInterval) {
            clearInterval(this.cooldownCleanupInterval);
            this.cooldownCleanupInterval = null;
        }
        this.dropClient();
        this.searchRateLimiter.destroy();
        this.searchRateLimiter = new SlidingWindowRateLimiter(30, 220_000);
        soulseekConnectionStatus.set(0);
        sessionLog("SOULSEEK", "Disconnected");
    }

    /**
     * Reset all backoff/error counters and force immediate reconnection.
     * Use this when credentials change or when manually resetting connection state.
     */
    resetAndReconnect(): Promise<void> {
        // One at a time: a second reset waits for the one in flight rather than tearing its connection down mid-login.
        const run = this.reconnectRun.catch(() => {}).then(() => this.resetAndReconnectNow());
        this.reconnectRun = run;
        return run;
    }

    /** Wait for the reset-and-reconnect in flight, if any, and for the ones queued behind it. Never throws. */
    async reconnectSettled(): Promise<void> {
        let last: Promise<void>;
        do {
            last = this.reconnectRun;
            await last.catch(() => {});
        } while (last !== this.reconnectRun);
    }

    private async resetAndReconnectNow(): Promise<void> {
        sessionLog("SOULSEEK", "Resetting connection state and forcing reconnect...", "DEBUG");

        this.failedConnectionAttempts = 0;
        this.consecutiveEmptySearches = 0;
        this.lastConnectAttempt = 0;

        this.disconnect();

        try {
            await this.ensureConnected("force");
            sessionLog("SOULSEEK", "Reset and reconnect successful", "DEBUG");
        } catch (err: any) {
            sessionLog("SOULSEEK", `Reset and reconnect failed: ${err.message}`, "ERROR");
            throw err;
        }
    }

    /** Counts one more failure for a user, atomically so failures landing together all count. */
    async markUserFailed(username: string): Promise<void> {
        try {
            const [failures, restarted] = (await redisClient.eval(
                COUNT_FAILURE,
                1,
                failedUserKey(username),
                this.FAILED_USER_TTL,
                new Date().toISOString()
            )) as [number, number];

            if (restarted) {
                sessionLog("SOULSEEK", `Unreadable failure record for ${username}: counting again from 1`, "WARN");
            }
            if (failures >= this.FAILURE_THRESHOLD) {
                sessionLog("SOULSEEK", `User ${username} blocked: ${failures} failures (24h TTL)`, "WARN");
            }
        } catch (err: any) {
            sessionLog("SOULSEEK", `Failed to mark user as failed: ${err.message}`, "ERROR");
        }
    }

    /** The users among `usernames` at the failure limit, read from Redis once for all. A failed read blocks nobody. */
    async blockedUsersAmong(usernames: string[]): Promise<Set<string>> {
        const distinct = [...new Set(usernames)];
        const blocked = new Set<string>();
        if (distinct.length === 0) return blocked;
        try {
            const records = await redisClient.mget(distinct.map(failedUserKey));
            records.forEach((data, i) => {
                if (!data) return;
                try {
                    if (JSON.parse(data).failures >= this.FAILURE_THRESHOLD) blocked.add(distinct[i]);
                } catch (err: any) {
                    sessionLog("SOULSEEK", `Unreadable failure record for ${distinct[i]}: ${err.message}`, "WARN");
                }
            });
        } catch (err: any) {
            sessionLog("SOULSEEK", `Failed to check if users are blocked: ${err.message}`, "ERROR");
        }
        return blocked;
    }
}

export const soulseekService = new SoulseekService();

// It reconnects only when what it connects with changed: whether it is on, the account, or the slskd backend and its
// folder.
onSystemSettingsChange(
    "soulseek",
    ["soulseekEnabled", "soulseekUsername", "soulseekPassword", "soulseekMode", "slskdUrl", "slskdApiKey", "soulseekDownloadPath"],
    async () => {
        try {
            await soulseekService.resetAndReconnect();
            sessionLog("SOULSEEK", "Reset and reconnected after a settings change", "DEBUG");
        } catch (err: any) {
            sessionLog("SOULSEEK", `Could not reconnect after a settings change (will retry on first search): ${err.message}`, "WARN");
        }
    },
);
