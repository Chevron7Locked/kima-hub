import { AxiosInstance } from "axios";
import { logger } from "../utils/logger";
import { config } from "../config";
import { getSystemSettings } from "../utils/systemSettings";
import { onSystemSettingsChange } from "../utils/systemSettingsListeners";
import { createLidarrClient, isKeyRefused, isNotLidarrsReply } from "./lidarrClient";
import { isUnreachableCode } from "../lib/soulseek/errors";
import { sourcePauseController } from "./sourcePauseController";
import { IntegrationError, LidarrSettingsUnreadable, UserFacingError } from "../utils/errors";
import type {
    LidarrAlbum,
    LidarrArtist,
    LidarrTrack,
    LidarrTag,
    LidarrRootFolder,
    LidarrAddArtistRequest,
    LidarrQueueItem,
    LidarrQueueResponse,
    LidarrHistoryRecord,
} from "../types/lidarr";

/** Why an acquisition failed, which decides the fallback. */
export enum AcquisitionErrorType {
    ALBUM_NOT_FOUND = "ALBUM_NOT_FOUND",
    NO_RELEASES_AVAILABLE = "NO_RELEASES_AVAILABLE",
    ALREADY_OWNED = "ALREADY_OWNED",
    LIDARR_UNAVAILABLE = "LIDARR_UNAVAILABLE",
    LIDARR_KEY_REFUSED = "LIDARR_KEY_REFUSED",
}

/** What Activity shows for a Lidarr download that could not start, by why it failed. */
export function lidarrFailureLabel(type?: AcquisitionErrorType): string {
    if (type === AcquisitionErrorType.NO_RELEASES_AVAILABLE) return "No sources available";
    if (type === AcquisitionErrorType.ALBUM_NOT_FOUND) return "Not in Lidarr";
    if (type === AcquisitionErrorType.LIDARR_UNAVAILABLE) return "Lidarr not answering";
    if (type === AcquisitionErrorType.LIDARR_KEY_REFUSED) return KEY_REFUSED_MESSAGE;
    return "Failed to start";
}

const ARTIST_ALREADY_REMOVED = "Artist already removed";
const KEY_REFUSED_MESSAGE = "Lidarr refused the API key";

/** A key the address refused, as the failure of a job's start or search check: waiting does not mend it. */
function keyRefusedFailure(error: unknown): AcquisitionError | null {
    if (!isKeyRefused(error)) return null;
    const failure = new AcquisitionError(KEY_REFUSED_MESSAGE, AcquisitionErrorType.LIDARR_KEY_REFUSED, false, error);
    markWatchedAlbum(failure, watchedAlbumOf(error));
    return failure;
}

/** An acquisition failure carrying its type and whether the fallback may try again. */
export class AcquisitionError extends Error {
    public readonly type: AcquisitionErrorType;
    public readonly isRecoverable: boolean;
    public readonly originalError?: Error;
    /** The Lidarr album Kima had set watching before this failure, if it got that far. */
    public lidarrAlbumId?: number;

    constructor(
        message: string,
        type: AcquisitionErrorType,
        isRecoverable: boolean = true,
        originalError?: Error
    ) {
        super(message);
        this.name = "AcquisitionError";
        this.type = type;
        this.isRecoverable = isRecoverable;
        this.originalError = originalError;

        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, AcquisitionError);
        }
    }
}

/** What one run of Lidarr asks knows (one check cycle, one import failure, one retry of owed releases or stops):
 * `silent` once an ask got no answer, after which the run asks Lidarr nothing more; `keyRefused` once the cause was
 * the API key, so the run fails the starts and search checks it reaches instead of leaving them for later. */
export interface LidarrRun {
    silent: boolean;
    keyRefused?: boolean;
}

/**
 * Whether an ask got no answer from Lidarr: it timed out, was refused, its API key was refused (the reason the run
 * then fails its starts and search checks), or its settings could not be read.
 */
export function gaveNoAnswer(error: unknown): boolean {
    if (isKeyRefusal(error)) return true;
    if (error instanceof AcquisitionError) return error.type === AcquisitionErrorType.LIDARR_UNAVAILABLE;
    return (error as any)?.isAxiosError === true && !(error as any).response;
}

/** Whether Lidarr's address refused the API key: the raw fault, or a job's start or search check failed by it. */
function isKeyRefusal(error: unknown): boolean {
    return isKeyRefused(error) || (error instanceof AcquisitionError && error.type === AcquisitionErrorType.LIDARR_KEY_REFUSED);
}

/** Marks `run` silent when `error` is no answer from Lidarr, and as refused when the cause is the API key. */
export function noteNoAnswer(error: unknown, run?: LidarrRun): void {
    if (!run || !gaveNoAnswer(error)) return;
    run.silent = true;
    if (isKeyRefusal(error)) run.keyRefused = true;
}

// The name from before Kima was renamed: it is the tag already on users' Lidarr artists, so it stays.
const DISCOVERY_TAG_LABEL = "lidify-discovery";

// Asks of Lidarr's queue in one read: page 1, then re-asks while the queue grows between asks.
const QUEUE_ASKS = 3;
// How long Lidarr has to answer one ask, unless the call gives its own.
const ASK_TIMEOUT_MS = 30_000;
// Longest a whole queue read can take: each of its asks answers or fails within `ASK_TIMEOUT_MS`.
export const QUEUE_READ_LONGEST_MS = QUEUE_ASKS * ASK_TIMEOUT_MS;
// Page 1's size: a queue this long or shorter is read in one ask.
const QUEUE_PAGE_SIZE = 1000;

/**
 * Lidarr's download queue, every item (unknown artists too), as one reply, never pages stitched together: Lidarr pages
 * it, so a page 1 holding fewer than its `totalRecords` is asked again at that size, up to `QUEUE_ASKS` asks. Past
 * that, the reply holding the most records is used and the shortfall logged. A reply with no `records` array is
 * passed on for the caller to judge.
 */
async function readQueue(client: AxiosInstance): Promise<LidarrQueueResponse> {
    let pageSize = QUEUE_PAGE_SIZE;
    let fullest: LidarrQueueResponse | undefined;
    for (let ask = 1; ask <= QUEUE_ASKS; ask++) {
        const { data } = await client.get<LidarrQueueResponse>("/api/v1/queue", {
            params: { page: 1, pageSize, includeUnknownArtistItems: true },
        });
        if (!Array.isArray(data?.records)) return data;
        const listsMore = data.totalRecords > data.records.length;
        if (!listsMore) return data;
        if (!fullest || data.records.length > fullest.records.length) fullest = data;
        pageSize = data.totalRecords;
    }
    logger.warn(
        `[LIDARR] Queue still growing after ${QUEUE_ASKS} asks: read ${fullest!.records.length} of ${fullest!.totalRecords} items`
    );
    return fullest!;
}

// Lidarr ends a search with "{n} reports downloaded"; n counts grabs, not results.
const NOTHING_GRABBED = /\b0 reports downloaded/;
// Lidarr's rejections for a release no better than the files it already has.
const EXISTING_FILES = /^Existing files\b/i;

/** Whether a finished search grabbed nothing; throws for a search that did not complete. */
function nothingGrabbed(search: SearchCommand, albumTitle: string): boolean {
    if (search.status !== "completed") {
        throw new AcquisitionError(
            `Lidarr's search for "${albumTitle}" ${search.status}${search.message ? `: ${search.message}` : ""}`,
            AcquisitionErrorType.NO_RELEASES_AVAILABLE,
            true
        );
    }
    return NOTHING_GRABBED.test(search.message);
}

function albumGone(albumId: number, albumTitle: string): AcquisitionError {
    return new AcquisitionError(
        `Lidarr no longer has "${albumTitle}" (album ${albumId})`,
        AcquisitionErrorType.ALBUM_NOT_FOUND,
        false
    );
}

/** A multi-album release: Lidarr's discography flag, or a title advertising N releases. */
export function looksLikeBundle(r: { discography?: boolean; title?: string }): boolean {
    return r.discography === true || /\(\s*\d+\s+releases?\b/i.test(r.title ?? "");
}

/**
 * Does the bundle's title claim the wanted album? A title mention, or a year range ("2017-2024") holding the album's
 * release year, which is how Lidarr links a discography release to albums.
 */
export function bundleCoversAlbum(releaseTitle: string | undefined, albumTitle: string, albumYear?: number): boolean {
    const rt = (releaseTitle ?? "").toLowerCase();
    if (rt.includes(albumTitle.toLowerCase())) return true;
    if (albumYear && albumYear > 0) {
        const m = rt.match(/(\d{4})\s*(?:-|–|—|to)\s*(\d{4})/);
        if (m && albumYear >= Number(m[1]) && albumYear <= Number(m[2])) return true;
    }
    return false;
}

function formatBytes(n?: number): string {
    if (!n && n !== 0) return "unknown size";
    const mb = n / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}
const RELEASE_SEARCH_TIMEOUT_MS = 90_000;
// Lidarr's history event type for a grab.
const HISTORY_GRABBED = 1;
const HISTORY_PAGE_SIZE = 100;

type SearchCommand = { commandId: number; status: string; message: string };

/** Connection failures, 5xx and Lidarr's SQLite lock clear on their own. A refused API key does not. */
function isTransient(error: any): boolean {
    if (isKeyRefused(error)) return false;
    if (error?.response) return error.response.status >= 500;
    return error?.isAxiosError === true || /database is locked/i.test(error?.message ?? "");
}

/** The cause of an outage in the person's words, for the end of "Lidarr unavailable"; empty when none is known. */
export function outageDetail(error: any): string {
    if (isNotLidarrsReply(error)) return `: ${error.message}`;
    if (error?.response?.status) return ` (HTTP ${error.response.status})`;
    if (isUnreachableCode(error?.code)) return " (could not be reached)";
    if (/database is locked/i.test(error?.message ?? "")) return " (its database is locked)";
    return "";
}

/**
 * What a Discover caller brings to `addAlbum`: the check that puts Discover's tag back on an artist Kima's records show
 * is Discover's. A library request passes nothing. A refused API key throws, and `addAlbum` fails by it.
 */
interface DiscoveryAdd {
    restoreTag(artist: LidarrArtist, tagId: number): Promise<"tagged" | "not Discover's" | "refused">;
}

/** Names, on an error that left `addAlbum`, the Lidarr album it had set watching; a name already there is kept. */
export function markWatchedAlbum(error: unknown, albumId: number | undefined): void {
    if (albumId === undefined || typeof error !== "object" || error === null) return;
    (error as { lidarrAlbumId?: number }).lidarrAlbumId ??= albumId;
}

/** The Lidarr album an error from `addAlbum` says was set watching, if any. */
export function watchedAlbumOf(error: unknown): number | undefined {
    const id = (error as { lidarrAlbumId?: unknown } | null)?.lidarrAlbumId;
    return typeof id === "number" ? id : undefined;
}

class LidarrService {
    private client: AxiosInstance | null = null;
    private enabled: boolean;
    private initialized: boolean = false;
    /** Bumped by `reinitialize`, so a settings read that a save overtook is redone. */
    private settingsGeneration = 0;
    private qualityProfileId: number | null = null;
    private metadataProfileId: number | null = null;

    private readonly API_TIMEOUT_DEFAULT = ASK_TIMEOUT_MS;

    private readonly COMMAND_POLL_TIMEOUT_DEFAULT = 30000;
    private readonly COMMAND_POLL_INTERVAL = 2000;

    private readonly METADATA_FETCH_MAX_ATTEMPTS = 10;
    private readonly METADATA_FETCH_DELAY = 2000;
    private readonly ARTIST_REFRESH_WAIT_MS = 5000;
    private readonly REFRESH_POLL_MS = 2000;
    private readonly REFRESH_WAIT_LIMIT_MS = 120_000;

    // Kept with the client that read it, so a list from the Lidarr before a settings save is never served after it.
    private artistCache: { client: AxiosInstance; data: LidarrArtist[]; fetchedAt: number } | null = null;
    private readonly ARTIST_CACHE_TTL = 30_000; // 30 seconds

    // An add is joined only by a request on the same client: one begun before a settings save is not this Lidarr's.
    private artistAddInFlight = new Map<string, { client: AxiosInstance; add: Promise<LidarrArtist | null> }>();

    private readonly ARTIST_ADD_SETTLE_MS = 2000;

    constructor() {
        this.enabled = config.lidarr?.enabled || false;

        if (this.enabled && config.lidarr) {
            this.client = this.createClient(config.lidarr.url, config.lidarr.apiKey);
        }
    }

    private readonly outageListeners = new Set<() => void>();

    /**
     * Calls `listener` each time a request fails as an outage would (no answer, or a 5xx), so the Lidarr health check
     * can run at once. Returns a remover.
     */
    onOutage(listener: () => void): () => void {
        this.outageListeners.add(listener);
        return () => void this.outageListeners.delete(listener);
    }

    private createClient(baseURL: string, apiKey: string): AxiosInstance {
        const client = createLidarrClient(baseURL, apiKey, this.API_TIMEOUT_DEFAULT);
        client.interceptors.response.use(undefined, (error) => {
            if (isTransient(error)) for (const listener of this.outageListeners) listener();
            return Promise.reject(error);
        });
        return client;
    }

    /**
     * Loads the settings once; answers the read's fault when they could not be read, which is never stored. A read a
     * settings save overtook (`reinitialize` ran while it waited) is redone, so the saved settings are the ones kept.
     */
    private async ensureInitialized(): Promise<LidarrSettingsUnreadable | null> {
        if (this.initialized) return null;

        try {
            const generation = this.settingsGeneration;
            const settings = await getSystemSettings();
            if (generation !== this.settingsGeneration) return this.ensureInitialized();
            this.qualityProfileId = settings?.lidarrQualityProfileId ?? null;
            this.metadataProfileId = settings?.lidarrMetadataProfileId ?? null;

            if (settings && settings.lidarrEnabled) {
                const url = settings.lidarrUrl || config.lidarr?.url;
                const apiKey = settings.lidarrApiKey || config.lidarr?.apiKey;

                if (url && apiKey) {
                    logger.debug("Lidarr configured from database");
                    this.client = this.createClient(url, apiKey);
                    this.enabled = true;
                } else {
                    logger.warn("  Lidarr enabled but missing URL or API key");
                    this.enabled = false;
                }
            } else if (config.lidarr) {
                logger.debug("Lidarr configured from .env");
                this.client = this.createClient(config.lidarr.url, config.lidarr.apiKey);
                this.enabled = true;
            } else {
                logger.debug("  Lidarr not enabled");
                this.enabled = false;
            }
            this.initialized = true;
            return null;
        } catch (error) {
            // Not settled: the next use reads the settings again rather than taking Lidarr as off until a restart.
            logger.error("Failed to load Lidarr settings:", error);
            return new LidarrSettingsUnreadable(error);
        }
    }

    /**
     * The client, or a throw: Lidarr off is an `IntegrationError`; settings that could not be read are Lidarr not
     * answering (a recoverable `LIDARR_UNAVAILABLE`), so an acquisition holds its job rather than failing it.
     */
    private async requireClient(): Promise<AxiosInstance> {
        const unreadable = await this.ensureInitialized();
        if (unreadable) {
            throw new AcquisitionError(unreadable.message, AcquisitionErrorType.LIDARR_UNAVAILABLE, true, unreadable);
        }
        if (!this.enabled || !this.client) throw new IntegrationError("Lidarr not enabled", "lidarr");
        return this.client;
    }

    /** Whether Lidarr is on; throws `LidarrSettingsUnreadable` when its settings could not be read. */
    async isEnabled(): Promise<boolean> {
        await this.requireSettings();
        return this.enabled;
    }

    /** Loads the settings, throwing `LidarrSettingsUnreadable` when they could not be read. */
    private async requireSettings(): Promise<void> {
        const unreadable = await this.ensureInitialized();
        if (unreadable) throw unreadable;
    }

    /** The client, or null when Lidarr is off; settings that could not be read count as off. */
    private async clientOrNull(): Promise<AxiosInstance | null> {
        await this.ensureInitialized();
        return this.enabled ? this.client : null;
    }

    /** The client, or null when Lidarr is off; throws `LidarrSettingsUnreadable` when its settings can't be read. */
    private async clientOrThrowUnreadable(): Promise<AxiosInstance | null> {
        await this.requireSettings();
        return this.enabled ? this.client : null;
    }

    reinitialize(): void {
        this.settingsGeneration++;
        this.initialized = false;
        this.client = null;
        this.enabled = false;
        this.invalidateArtistCache();
    }

    /** The full artist list, cached for 30 s so an import fetches it a few times rather than once per album. */
    private async getArtistList(client: AxiosInstance): Promise<LidarrArtist[]> {
        if (this.artistCache?.client === client && (Date.now() - this.artistCache.fetchedAt) < this.ARTIST_CACHE_TTL) {
            return this.artistCache.data;
        }
        const response = await client.get("/api/v1/artist");
        this.artistCache = { client, data: response.data, fetchedAt: Date.now() };
        return response.data;
    }

    private invalidateArtistCache(): void {
        this.artistCache = null;
    }

    /**
     * Where and how Lidarr files a new artist: the asked music folder (or Lidarr's
     * first), with the profiles chosen in Kima or else that folder's defaults.
     */
    private async newArtistTarget(client: AxiosInstance, requestedPath: string): Promise<{
        rootFolderPath: string;
        qualityProfileId: number;
        metadataProfileId: number;
    }> {
        const folders: LidarrRootFolder[] = (await client.get("/api/v1/rootfolder")).data ?? [];
        const folder = folders.find((f) => f.path === requestedPath) ?? folders[0];
        if (!folder) {
            throw new UserFacingError("Add a music folder in Lidarr before downloading", 409);
        }
        const qualityProfileId = this.qualityProfileId ?? (folder.defaultQualityProfileId || null);
        const metadataProfileId = this.metadataProfileId ?? (folder.defaultMetadataProfileId || null);
        if (qualityProfileId === null || metadataProfileId === null) {
            throw new UserFacingError(
                `Lidarr's music folder ${folder.path} has no default profiles. Set them in Lidarr, or choose them in Kima's Lidarr settings`,
                409
            );
        }
        return { rootFolderPath: folder.path, qualityProfileId, metadataProfileId };
    }

    /**
     * Adds the artist with this MusicBrainz id, monitoring nothing on its own: each album Kima asks for is monitored
     * when added. Null when Lidarr does not know the id; Lidarr errors are thrown.
     */
    async addArtist(
        mbid: string,
        artistName: string,
        rootFolderPath: string,
        isDiscovery: boolean = false
    ): Promise<LidarrArtist | null> {
        return this.addArtistWith(await this.requireClient(), mbid, artistName, rootFolderPath, isDiscovery);
    }

    private async addArtistWith(
        client: AxiosInstance,
        mbid: string,
        artistName: string,
        rootFolderPath: string,
        isDiscovery: boolean
    ): Promise<LidarrArtist | null> {
        const existing = (await this.getArtistList(client)).find((a) => a.foreignArtistId === mbid);
        if (existing) return existing;
        const target = await this.newArtistTarget(client, rootFolderPath);

        const lookup = await client.get<LidarrArtist[]>("/api/v1/artist/lookup", {
            params: { term: `lidarr:${mbid}` },
        });
        const artistData = (lookup.data ?? []).find((a) => a.foreignArtistId === mbid);
        if (!artistData) {
            logger.error(`Lidarr does not know artist ${artistName} (${mbid})`);
            return null;
        }

        const discoveryTagId = isDiscovery ? await this.discoveryTagWith(client) : null;
        const artistPayload: LidarrAddArtistRequest = {
            foreignArtistId: artistData.foreignArtistId,
            artistName: artistData.artistName,
            ...target,
            monitored: true,
            monitorNewItems: "none",
            addOptions: { monitor: "existing", searchForMissingAlbums: false },
            ...(discoveryTagId ? { tags: [discoveryTagId] } : {}),
        };

        let added: LidarrArtist;
        try {
            added = (await client.post("/api/v1/artist", artistPayload)).data;
        } catch (postError: any) {
            const errorMsg = postError.response?.data?.[0]?.errorMessage || postError.message || "";
            if (errorMsg.includes("already exists") || errorMsg.includes("UNIQUE constraint failed")) {
                this.invalidateArtistCache();
                const raced = (await this.getArtistList(client)).find((a) => a.foreignArtistId === mbid);
                if (raced) return raced;
            }
            throw postError;
        }
        this.invalidateArtistCache();
        logger.debug(`Added artist to Lidarr: ${artistName}${isDiscovery ? " (tagged as discovery)" : ""}`);

        await new Promise((resolve) => setTimeout(resolve, this.ARTIST_ADD_SETTLE_MS));
        try {
            await client.post("/api/v1/command", { name: "RefreshArtist", artistId: added.id });
        } catch (refreshError: any) {
            logger.warn(`   Metadata refresh for ${artistName} failed: ${refreshError.message}`);
        }
        return added;
    }

    /** Poll a Lidarr command every 2 s for up to 30 s by default; one still going then is reported as running. */
    private async waitForCommand(
        client: AxiosInstance,
        commandId: number,
        timeoutMs: number = this.COMMAND_POLL_TIMEOUT_DEFAULT,
        pollIntervalMs: number = this.COMMAND_POLL_INTERVAL
    ): Promise<{ status: string; message: string }> {
        const startTime = Date.now();

        while (Date.now() - startTime < timeoutMs) {
            const response = await client.get(`/api/v1/command/${commandId}`);
            const { status, message, body } = response.data;

            if (status !== "started" && status !== "queued") {
                logger.debug(
                    `   Command ${commandId} completed with status: ${status}`
                );
                return {
                    status,
                    message: message || body?.records?.[0]?.message || "",
                };
            }

            await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        }

        return { status: "running", message: "" };
    }

    async addAlbum(
        rgMbid: string,
        artistName: string,
        albumTitle: string,
        rootFolderPath: string,
        artistMbid?: string,
        discovery?: DiscoveryAdd
    ): Promise<{ album: LidarrAlbum; searchCommandId?: number; searchStartedAt?: Date } | null> {
        const isDiscovery = discovery !== undefined;
        const client = await this.requireClient();

        if (await sourcePauseController.isPaused("lidarr")) {
            // The pause says why (the health check's reason); a failed read leaves the bare words.
            const why = (
                await sourcePauseController.getPause("lidarr").catch((error) => {
                    logger.debug(`   Could not read why Lidarr is paused: ${error.message}`);
                    return null;
                })
            )?.message;
            throw new AcquisitionError(
                why ? `Lidarr is paused: ${why}` : "Lidarr is paused",
                AcquisitionErrorType.LIDARR_UNAVAILABLE,
                true
            );
        }

        let watchedAlbumId: number | undefined;
        try {
            logger.debug(
                `   Adding album: ${albumTitle} by ${artistName}${
                    isDiscovery ? " (discovery)" : ""
                }`
            );
            logger.debug(`   Album MBID: ${rgMbid}`);
            logger.debug(`   Artist MBID: ${artistMbid || "none"}`);

            const existingArtistList = await this.getArtistList(client);
            let artist = existingArtistList.find(
                (a: LidarrArtist) =>
                    artistMbid && a.foreignArtistId === artistMbid
            );

            let justAddedArtist = false;

            if (!artist && artistMbid) {
                logger.debug(`   Adding artist first: ${artistName}`);

                const inFlight = this.artistAddInFlight.get(artistMbid);
                if (inFlight?.client === client) {
                    logger.debug(`   Artist ${artistMbid} add already in-flight, waiting...`);
                    const result = await inFlight.add;
                    artist = result ?? undefined;
                } else {
                    const addPromise = this.addArtistWith(
                        client,
                        artistMbid,
                        artistName,
                        rootFolderPath,
                        isDiscovery
                    ).finally(() => {
                        if (this.artistAddInFlight.get(artistMbid)?.add === addPromise) this.artistAddInFlight.delete(artistMbid);
                    });
                    this.artistAddInFlight.set(artistMbid, { client, add: addPromise });
                    const addedArtist = await addPromise;
                    artist = addedArtist ?? undefined;
                }

                if (!artist) {
                    logger.error(`Failed to add artist`);
                    return null;
                }

                justAddedArtist = true;
                logger.debug(
                    `   Artist added: ${artist.artistName} (ID: ${artist.id})`
                );
                logger.debug(
                    `   Waiting for Lidarr to populate album catalog...`
                );
            } else if (!artist) {
                logger.error(`Artist not found and no MBID provided`);
                return null;
            } else {
                logger.debug(
                    `   Artist already exists: ${artist.artistName} (ID: ${artist.id})`
                );
            }

            // Discover manages only artists it added, which carry its tag; a library
            // request takes the tag off, so Discover's cleanup leaves the artist alone.
            const discoveryTagId = await this.discoveryTagWith(client);
            let discoveryOwned = !!discoveryTagId && !!artist.tags?.includes(discoveryTagId);
            if (isDiscovery && !discoveryOwned && discoveryTagId) {
                // An earlier cleanup could take the tag off an artist that is Discover's by Kima's records; put it
                // back here too, or Discover refuses that artist for good. Discover brings the check, because the
                // module that holds it imports this one.
                discoveryOwned = (await discovery.restoreTag(artist, discoveryTagId)) === "tagged";
            }
            if (isDiscovery && !discoveryOwned) {
                logger.warn(
                    `   [Lidarr] ${artist.artistName} is in Lidarr outside Discover; not adding "${albumTitle}"`
                );
                return null;
            }
            if (!isDiscovery && discoveryOwned && !(await this.untagArtist(client, artist.id, [discoveryTagId!]))) {
                logger.warn(`   [Lidarr] ${artist.artistName} keeps the Discover tag; its weekly cleanup may remove it`);
            }

            let artistAlbums: LidarrAlbum[] = [];

            const artistAlbumsResponse = await client.get(
                `/api/v1/album?artistId=${artist.id}`
            );
            artistAlbums = artistAlbumsResponse.data;

            if (artistAlbums.length === 0 && justAddedArtist) {
                logger.debug(`   Waiting for Lidarr to fetch album metadata...`);

                const maxAttempts = this.METADATA_FETCH_MAX_ATTEMPTS;
                const retryDelay = this.METADATA_FETCH_DELAY;

                for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, retryDelay)
                    );

                    const retryResponse = await client.get(
                        `/api/v1/album?artistId=${artist.id}`
                    );
                    artistAlbums = retryResponse.data;

                    if (artistAlbums.length > 0) {
                        logger.debug(`   Albums loaded after ${attempt * (this.METADATA_FETCH_DELAY / 1000)}s`);
                        break;
                    }

                    if (attempt < maxAttempts) {
                        logger.debug(
                            `   Attempt ${attempt}/${maxAttempts}: Still waiting...`
                        );
                    } else {
                        logger.warn(
                            `Timeout reached after ${
                                (maxAttempts * this.METADATA_FETCH_DELAY) / 1000
                            }s - artist catalog may still be populating`
                        );
                    }
                }
            } else if (artistAlbums.length === 0 && !justAddedArtist) {
                logger.debug(
                    `   Artist exists but has 0 albums - refreshing metadata...`
                );
                try {
                    await this.refreshArtistAndWait(client, artist.id);

                    const retryResponse = await client.get(
                        `/api/v1/album?artistId=${artist.id}`
                    );
                    artistAlbums = retryResponse.data;
                } catch {
                    logger.warn(`   Metadata refresh failed`);
                }
            }

            logger.debug(
                `   Found ${artistAlbums.length} albums for ${artist.artistName}`
            );

            // Only the album asked for: one the artist's list lacks (its metadata
            // profile leaves the type out, or it was removed) is added by its id.
            const albumData =
                artistAlbums.find((a: LidarrAlbum) => a.foreignAlbumId === rgMbid) ??
                (await this.addAlbumById(client, artist, rgMbid));
            if (!albumData) {
                throw new AcquisitionError(
                    `Lidarr doesn't know "${albumTitle}" (${rgMbid})`,
                    AcquisitionErrorType.ALBUM_NOT_FOUND,
                    false
                );
            }

            logger.debug(
                `   Found album in catalog: ${albumData.title} (ID: ${albumData.id})`
            );

            if (isDiscovery && (albumData.statistics?.trackFileCount ?? 0) > 0) {
                logger.warn(
                    `   [Lidarr] "${albumData.title}" already has files in Lidarr; Discover only fetches new albums`
                );
                return null;
            }

            if (albumData.statistics?.percentOfTracks >= 100) {
                throw new AcquisitionError(
                    `Already in Lidarr: all ${albumData.statistics.trackFileCount} tracks`,
                    AcquisitionErrorType.ALREADY_OWNED,
                    false
                );
            }

            if (!artist.monitored) {
                logger.debug(`   Enabling artist monitoring...`);
                await client.put(`/api/v1/artist/${artist.id}`, {
                    ...artist,
                    monitored: true,
                });
                logger.debug(`   Artist monitoring enabled`);
            } else {
                logger.debug(`   Artist already monitored`);
            }

            // Kima asks for the album, not one edition: anyReleaseOk lets Lidarr grab any
            // edition and, on import, monitor whichever one the files match.
            const fullAlbum = (await client.get(`/api/v1/album/${albumData.id}`)).data;
            await client.put(`/api/v1/album/${fullAlbum.id}`, {
                ...fullAlbum,
                monitored: true,
                anyReleaseOk: true,
            });
            watchedAlbumId = fullAlbum.id;
            const updatedAlbum = (await client.get(`/api/v1/album/${fullAlbum.id}`)).data;
            if (!updatedAlbum.monitored || !updatedAlbum.anyReleaseOk) {
                logger.error(`   Lidarr did not keep monitoring for "${updatedAlbum.title}" (ID: ${updatedAlbum.id})`);
            }

            if ((updatedAlbum.releases?.length || 0) === 0) {
                logger.warn(`Album has 0 releases - refreshing artist metadata from MusicBrainz...`);
                await this.refreshArtistAndWait(client, artist.id);
                const refreshed = (await client.get(`/api/v1/album/${updatedAlbum.id}`)).data;
                if ((refreshed.releases?.length || 0) === 0) {
                    logger.warn(`   Still no releases after refresh; the search may find nothing`);
                }
            }

            const searchStartedAt = new Date();
            const search = await this.runAlbumSearch(client, updatedAlbum.id);
            if (search.status === "running") {
                logger.debug(`   Lidarr is still searching for "${updatedAlbum.title}"`);
                return { album: updatedAlbum, searchCommandId: search.commandId, searchStartedAt };
            }
            if (nothingGrabbed(search, albumTitle)) {
                await this.afterNothingGrabbed(client, updatedAlbum.id, albumTitle, !isDiscovery);
            }
            logger.debug(`   Album download started: ${updatedAlbum.title}`);
            return { album: updatedAlbum };
        } catch (error: any) {
            markWatchedAlbum(error, watchedAlbumId);
            if (error instanceof AcquisitionError) throw error;
            logger.error("Lidarr add album error:", error.response?.data || error.message);
            const refused = keyRefusedFailure(error);
            if (refused) throw refused;
            if (isTransient(error)) {
                // An address that is not Lidarr says why in its own words, so a person reads what to check.
                const unavailable = new AcquisitionError(
                    `Lidarr unavailable${outageDetail(error)}`,
                    AcquisitionErrorType.LIDARR_UNAVAILABLE,
                    true,
                    error
                );
                markWatchedAlbum(unavailable, watchedAlbumId);
                throw unavailable;
            }
            throw error;
        }
    }

    /** Ask Lidarr to search for one album again; the watcher follows the search by its command id. */
    async startAlbumSearch(albumId: number): Promise<number> {
        return this.startSearchWith(await this.requireClient(), albumId);
    }

    private async startSearchWith(client: AxiosInstance, albumId: number): Promise<number> {
        const command = await client.post("/api/v1/command", { name: "AlbumSearch", albumIds: [albumId] });
        return command.data.id;
    }

    /** Start Lidarr's search for one album and wait for it, up to 30 s; a longer search is reported as running. */
    private async runAlbumSearch(client: AxiosInstance, albumId: number): Promise<SearchCommand> {
        const commandId = await this.startSearchWith(client, albumId);
        return { commandId, ...(await this.waitForCommand(client, commandId)) };
    }

    /**
     * Where a search Kima started stands now: still running, or finished. A
     * command Lidarr no longer lists (it restarted) counts as finished.
     */
    async searchStatus(commandId: number): Promise<SearchCommand> {
        const client = await this.requireClient();
        try {
            const { status, message, body } = (await client.get(`/api/v1/command/${commandId}`)).data;
            const running = status === "queued" || status === "started";
            return { commandId, status: running ? "running" : status, message: message || body?.records?.[0]?.message || "" };
        } catch (error: any) {
            if (error.response?.status === 404) return { commandId, status: "completed", message: "" };
            throw keyRefusedFailure(error) ?? error;
        }
    }

    /**
     * A finished search either grabbed a release, or nothing was grabbed and the error says why in Lidarr's own words.
     * A library request whose only candidates were bundles turned down for albums already owned grabs one. An album
     * Lidarr no longer has is `ALBUM_NOT_FOUND` for every request, bundles allowed or not.
     */
    async finishSearch(
        search: SearchCommand,
        albumId: number,
        albumTitle: string,
        allowBundle: boolean,
        after?: string
    ): Promise<void> {
        if (!nothingGrabbed(search, albumTitle)) return;
        try {
            if (!allowBundle && !(await this.getAlbum(albumId))) throw albumGone(albumId, albumTitle);
            await this.afterNothingGrabbed(await this.requireClient(), albumId, albumTitle, allowBundle, after);
        } catch (error) {
            throw keyRefusedFailure(error) ?? error;
        }
    }

    private async afterNothingGrabbed(
        client: AxiosInstance,
        albumId: number,
        albumTitle: string,
        allowBundle: boolean,
        after?: string
    ): Promise<void> {
        // Discover stays album-scoped (a bundle would import the artist's whole
        // discography off one discovery request), and a job a bundle already
        // failed is not given another.
        if (allowBundle) {
            const album = await this.getAlbum(albumId);
            if (!album) throw albumGone(albumId, albumTitle);
            const wanted = { id: albumId, title: albumTitle, releaseDate: album.releaseDate };
            if (await this.tryBundleGrab(client, album.artistId, wanted)) {
                logger.debug(`   Bundle grab started for "${albumTitle}"`);
                return;
            }
        }
        throw await this.nothingGrabbedError(client, albumId, albumTitle, after);
    }

    /**
     * Whether Lidarr holds every track of an album, for the edition it monitors; an album it no longer has is not
     * whole.
     */
    async albumWhole(albumId: number): Promise<boolean> {
        const client = await this.requireClient();
        try {
            const { data } = await client.get<LidarrAlbum>(`/api/v1/album/${albumId}`);
            return (data.statistics?.percentOfTracks ?? 0) >= 100;
        } catch (error: any) {
            if (error.response?.status === 404) return false;
            throw error;
        }
    }

    /**
     * Every history record of one type for a download, all its pages, and how far Lidarr's clock (its reply's `Date`)
     * runs ahead of Kima's.
     */
    private async historyRecords(client: AxiosInstance, downloadId: string, historyType: number) {
        type Page = { records?: { id: number; albumId: number; date: string }[]; totalRecords?: number };
        const sent = Date.now();
        const records: NonNullable<Page["records"]> = [];
        let skewMs = 0;
        for (let page = 1; ; page++) {
            const { data, headers } = await client.get<Page>("/api/v1/history", {
                params: { page, pageSize: HISTORY_PAGE_SIZE, eventType: historyType, downloadId },
            });
            if (page === 1) {
                const lidarrNow = new Date(String(headers?.date ?? "")).getTime();
                skewMs = isNaN(lidarrNow) ? 0 : lidarrNow - sent;
            }
            records.push(...(data.records ?? []));
            const full = (data.records?.length ?? 0) >= HISTORY_PAGE_SIZE;
            if (!full || records.length >= (data.totalRecords ?? Infinity)) return { records, skewMs };
        }
    }

    /**
     * The history dates of a download's records of one history type (one album's, given `albumId`), and Lidarr's clock
     * skew from Kima's; none when Lidarr is off, a throw when unreadable.
     */
    async historyDates(
        downloadId: string,
        historyType: number,
        albumId?: number
    ): Promise<{ dates: string[]; skewMs: number }> {
        const client = await this.clientOrThrowUnreadable();
        if (!client) return { dates: [], skewMs: 0 };
        const { records, skewMs } = await this.historyRecords(client, downloadId, historyType);
        return { dates: records.filter((r) => albumId === undefined || r.albumId === albumId).map((r) => r.date), skewMs };
    }

    /**
     * Marks an imported single-album grab failed as Lidarr's own "mark as failed" does: the release is blocklisted and,
     * with "redownload failed" on, Lidarr searches again. False for a bundle or a download with no grab; throws when
     * Lidarr's settings could not be read.
     */
    async markDownloadFailed(downloadId: string): Promise<boolean> {
        const client = await this.clientOrThrowUnreadable();
        if (!client) return false;
        const { records: grabs } = await this.historyRecords(client, downloadId, HISTORY_GRABBED);
        if (grabs.length === 0 || new Set(grabs.map((g) => g.albumId)).size > 1) return false;
        await client.post(`/api/v1/history/failed/${grabs[0].id}`);
        return true;
    }

    /**
     * The albums Lidarr has a search queued or running for, its own after a failed download included. Throws when
     * Lidarr's settings could not be read, so an unknown is never read as "none".
     */
    async albumsBeingSearched(): Promise<Set<number>> {
        const client = await this.clientOrThrowUnreadable();
        if (!client) return new Set();
        return new Set((await this.activeCommands(client, "AlbumSearch")).flatMap((c) => c.body?.albumIds ?? []));
    }

    /** Lidarr's commands of one kind that are queued or running. */
    private async activeCommands(
        client: AxiosInstance,
        name: string
    ): Promise<{ body?: { albumIds?: number[]; artistIds?: number[] } }[]> {
        const { data } = await client.get<{ name: string; status: string; body?: { albumIds?: number[]; artistIds?: number[] } }[]>(
            "/api/v1/command",
            { timeout: this.API_TIMEOUT_DEFAULT }
        );
        return data.filter((c) => c.name === name && (c.status === "queued" || c.status === "started"));
    }

    private async refreshArtistAndWait(client: AxiosInstance, artistId: number): Promise<void> {
        await client.post("/api/v1/command", { name: "RefreshArtist", artistId });
        await new Promise((resolve) => setTimeout(resolve, this.ARTIST_REFRESH_WAIT_MS));
    }

    /**
     * Adds exactly this album to an artist already in Lidarr, by its MusicBrainz id; null when Lidarr's metadata does
     * not know it.
     */
    private async addAlbumById(client: AxiosInstance, artist: LidarrArtist, rgMbid: string): Promise<LidarrAlbum | null> {
        const { data: found } = await client.get<LidarrAlbum[]>("/api/v1/album/lookup", {
            params: { term: `lidarr:${rgMbid}` },
        });
        const album = found.find((a) => a.foreignAlbumId === rgMbid);
        if (!album) return null;
        logger.debug(`   Adding "${album.title}" to ${artist.artistName} in Lidarr by its id`);
        const { data } = await client.post<LidarrAlbum>("/api/v1/album", {
            ...album,
            artist,
            artistId: artist.id,
            monitored: true,
            anyReleaseOk: true,
            addOptions: { searchForNewAlbum: false },
        });
        return data;
    }

    // Grabs a multi-album bundle covering the album, as Lidarr's "download anyway" does, when Lidarr has no objection
    // or refused only because other albums in it are owned. An album search never lists a bundle, so the artist's
    // releases are searched. Any other rejection leaves it alone. True when the grab started.
    private async tryBundleGrab(
        client: AxiosInstance,
        artistId: number,
        album: { title: string; releaseDate?: string; id: number }
    ): Promise<boolean> {
        let releases: any[] = [];
        try {
            releases = (
                await client.get("/api/v1/release", {
                    params: { artistId },
                    timeout: RELEASE_SEARCH_TIMEOUT_MS,
                })
            ).data ?? [];
        } catch (error: any) {
            logger.warn(`   Bundle scan for artist ${artistId} failed: ${error.message}`);
            return false;
        }

        const year = album.releaseDate ? Number(album.releaseDate.slice(0, 4)) : undefined;
        const candidates = releases.filter(
            (r) =>
                looksLikeBundle(r) &&
                (r.rejections ?? []).every((m: string) => EXISTING_FILES.test(m)) &&
                bundleCoversAlbum(r.title, album.title, year)
        );
        if (candidates.length === 0) return false;

        candidates.sort(
            (a, b) =>
                (a.size ?? Infinity) - (b.size ?? Infinity) ||
                (b.statistics?.seeders ?? 0) - (a.statistics?.seeders ?? 0)
        );
        const pick = candidates[0];

        try {
            await client.post("/api/v1/release", {
                guid: pick.guid,
                indexerId: pick.indexerId,
            });
        } catch (error: any) {
            logger.warn(`   Bundle grab rejected (${error.response?.status}): ${pick.title}`);
            return false;
        }
        logger.debug(`   Bundle grabbed: "${pick.title}" (${formatBytes(pick.size)})`);
        return true;
    }

    /** `after`: the failed release a retry follows, which the message leads with. */
    private async nothingGrabbedError(
        client: AxiosInstance,
        albumId: number,
        albumTitle: string,
        after?: string
    ): Promise<AcquisitionError> {
        let releases: { rejections?: string[] }[] = [];
        try {
            releases = (
                await client.get("/api/v1/release", {
                    params: { albumId },
                    timeout: RELEASE_SEARCH_TIMEOUT_MS,
                })
            ).data ?? [];
        } catch (error: any) {
            logger.warn(`   Release list for album ${albumId} unavailable: ${error.message}`);
        }

        const reasons = releases.flatMap((r) => r.rejections ?? []);
        const owned =
            releases.length > 0 &&
            releases.every((r) => (r.rejections ?? []).length > 0 && r.rejections!.every((m) => EXISTING_FILES.test(m)));
        const counts = new Map<string, number>();
        for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
        const top = [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([reason, n]) => `${reason} (${n})`);
        // "Existing files" on the album's own release list is not proof the album
        // is complete (its track count is): a bundle's rejection often belongs to
        // the other albums it is linked to. Reported as availability, recoverable.
        const detail = owned
            ? "every release was rejected as existing files"
            : releases.length === 0
              ? after
                  ? "no other release found"
                  : "indexers found no releases"
              : `${releases.length} found, none approved: ${top.join("; ")}`;
        return new AcquisitionError(
            `${after ?? `No releases available for "${albumTitle}"`} - ${detail}`,
            AcquisitionErrorType.NO_RELEASES_AVAILABLE,
            true
        );
    }

    async getArtists(): Promise<LidarrArtist[]> {
        const client = await this.clientOrNull();
        return client ? this.artistsWith(client) : [];
    }

    /** The artist list, or none when Lidarr does not answer. */
    private async artistsWith(client: AxiosInstance): Promise<LidarrArtist[]> {
        try {
            return await this.getArtistList(client);
        } catch (error) {
            logger.error("Lidarr get artists error:", error);
            return [];
        }
    }

    /** Deletes an artist from Lidarr by MusicBrainz id, optionally with its files. */
    async deleteArtist(
        mbid: string,
        deleteFiles: boolean = true
    ): Promise<{ success: boolean; message: string }> {
        const unreadable = await this.ensureInitialized();
        if (unreadable) return { success: false, message: unreadable.message };
        const client = this.enabled ? this.client : null;
        if (!client) {
            return {
                success: false,
                message: "Lidarr not enabled or configured",
            };
        }

        if (!mbid || mbid.startsWith("temp-")) {
            return { success: false, message: "Invalid or temporary MBID" };
        }

        try {
            // A fresh list: an id from the cached one may be of an artist Lidarr has since added back under a new id.
            this.invalidateArtistCache();
            const artists = await this.getArtistList(client);
            const lidarrArtist = artists.find(
                (a) => a.foreignArtistId === mbid
            );

            if (!lidarrArtist) {
                logger.debug(
                    `[LIDARR] Artist with MBID ${mbid} not found in Lidarr`
                );
                return {
                    success: true,
                    message:
                        "Artist not in Lidarr (already removed or never added)",
                };
            }

            logger.debug(
                `[LIDARR] Deleting artist: ${lidarrArtist.artistName} (ID: ${lidarrArtist.id})`
            );

            const removed = await this.removeArtist(client, lidarrArtist.id, deleteFiles);
            if (!removed.success || removed.message === ARTIST_ALREADY_REMOVED) return removed;
            logger.debug(
                `[LIDARR] Successfully deleted artist: ${lidarrArtist.artistName}`
            );
            return {
                success: true,
                message: `Deleted ${lidarrArtist.artistName} from Lidarr`,
            };
        } catch (error: any) {
            logger.error(
                "[LIDARR] Delete artist error:",
                error?.message || error
            );
            return {
                success: false,
                message: error?.message || "Failed to delete from Lidarr",
            };
        }
    }

    /** One album, or null when Lidarr no longer has it. Any other error throws. */
    async getAlbum(albumId: number): Promise<LidarrAlbum | null> {
        const client = await this.requireClient();
        try {
            return (await client.get(`/api/v1/album/${albumId}`)).data;
        } catch (error: any) {
            if (error.response?.status === 404) return null;
            throw error;
        }
    }

    /** One artist, or null when Lidarr no longer has it. Any other error throws. */
    async getArtistById(artistId: number): Promise<LidarrArtist | null> {
        const client = await this.requireClient();
        try {
            return (await client.get(`/api/v1/artist/${artistId}`)).data;
        } catch (error: any) {
            if (error.response?.status === 404) return null;
            throw error;
        }
    }

    /** Every album Lidarr lists for an artist. Errors throw. */
    async getAlbumsByArtistId(artistId: number): Promise<LidarrAlbum[]> {
        const client = await this.requireClient();
        return (await client.get("/api/v1/album", { params: { artistId } })).data ?? [];
    }

    /**
     * How many files Lidarr tracks for each of an artist's albums, by Lidarr album id, in one call: for when its album
     * listing leaves the counts out. An album with no files is absent. Errors throw.
     */
    async getTrackFileCountsByArtist(artistId: number): Promise<Map<number, number>> {
        const client = await this.requireClient();
        const files = (await client.get("/api/v1/trackfile", { params: { artistId } })).data;
        if (!Array.isArray(files)) throw new Error(`Lidarr gave no file list for artist ${artistId}`);
        const counts = new Map<number, number>();
        for (const file of files as { albumId?: unknown }[]) {
            if (typeof file.albumId !== "number") throw new Error(`Lidarr listed a file of artist ${artistId} with no album`);
            counts.set(file.albumId, (counts.get(file.albumId) ?? 0) + 1);
        }
        return counts;
    }

    /**
     * Deletes an album or artist by Lidarr id without an import-list exclusion; one already gone (404) counts as done.
     */
    private async deleteResource(client: AxiosInstance, resource: "album" | "artist", id: number, deleteFiles: boolean): Promise<void> {
        try {
            await client.delete(`/api/v1/${resource}/${id}`, {
                params: { deleteFiles, addImportListExclusion: false },
                timeout: this.API_TIMEOUT_DEFAULT,
            });
        } catch (error: any) {
            if (error.response?.status !== 404) throw error;
        }
    }

    /** Delete an album from Lidarr; a 404 counts as done. Callers go through discovery/lidarrRemoval. */
    async deleteAlbumById(albumId: number, deleteFiles: boolean): Promise<void> {
        await this.deleteResource(await this.requireClient(), "album", albumId, deleteFiles);
    }

    /** The album Lidarr holds under this release-group id, or null when it has none. Errors throw. */
    async findAlbumByForeignId(albumMbid: string): Promise<LidarrAlbum | null> {
        const client = await this.requireClient();
        const albums: LidarrAlbum[] = (await client.get("/api/v1/album", { params: { foreignAlbumId: albumMbid } })).data ?? [];
        return albums.find((album) => album.foreignAlbumId === albumMbid) ?? null;
    }

    /** Whether Lidarr has this album with files already downloaded. */
    async isAlbumAvailable(albumMbid: string): Promise<boolean> {
        await this.ensureInitialized();

        if (!this.enabled || !this.client) {
            return false;
        }

        try {
            const response = await this.client.get("/api/v1/album", {
                params: { foreignAlbumId: albumMbid },
            });

            const albums = response.data;
            if (!albums || albums.length === 0) {
                return false;
            }

            for (const album of albums) {
                if (album.foreignAlbumId === albumMbid) {
                    const hasFiles = album.statistics?.percentOfTracks > 0;
                    if (hasFiles) {
                        return true;
                    }
                }
            }

            return false;
        } catch (error: any) {
            if (error.response?.status === 404) {
                return false;
            }
            logger.error("Lidarr album check error:", error.message);
            return false;
        }
    }

    /** The tracks Lidarr knows for a release-group id that have no files yet. */
    async getMissingTracksByAlbumMbid(
        albumMbid: string
    ): Promise<Array<{ title: string; trackNumber: number | null }>> {
        const client = await this.clientOrNull();
        if (!client || !albumMbid) {
            return [];
        }

        try {
            const albumResponse = await client.get<LidarrAlbum[]>(
                "/api/v1/album",
                {
                    params: { foreignAlbumId: albumMbid },
                }
            );

            const lidarrAlbum = (albumResponse.data || []).find(
                (a: LidarrAlbum) => a.foreignAlbumId === albumMbid
            );

            if (!lidarrAlbum) {
                return [];
            }

            const tracksResponse = await client.get<LidarrTrack[]>(
                "/api/v1/track",
                {
                    params: { albumId: lidarrAlbum.id },
                }
            );

            const tracks: LidarrTrack[] = tracksResponse.data || [];
            const parseTrackNumber = (
                track: LidarrTrack
            ): number | null => {
                const rawCandidates = [
                    track.trackNumber,
                    track.absoluteTrackNumber,
                    track.position,
                ];

                for (const rawValue of rawCandidates) {
                    const parsedValue = Number(rawValue);
                    if (Number.isFinite(parsedValue) && parsedValue > 0) {
                        return parsedValue;
                    }
                }

                const title = track.title || "";
                const titleNumberMatch = title.match(/^\s*(\d{1,3})\b/);
                if (titleNumberMatch) {
                    const parsedFromTitle = Number(titleNumberMatch[1]);
                    if (
                        Number.isFinite(parsedFromTitle) &&
                        parsedFromTitle > 0
                    ) {
                        return parsedFromTitle;
                    }
                }

                return null;
            };

            const missingTracks = tracks
                .filter((track: LidarrTrack) =>
                    track.hasFile === undefined
                        ? !track.trackFileId
                        : !track.hasFile
                )
                .map((track: LidarrTrack) => ({
                    title: track.title,
                    trackNumber: parseTrackNumber(track),
                }))
                .filter((track: { title: string; trackNumber: number | null }) =>
                    !!track.title
                )
                .sort(
                    (
                        a: { title: string; trackNumber: number | null },
                        b: { title: string; trackNumber: number | null }
                    ) => {
                    if (a.trackNumber === null && b.trackNumber === null) {
                        return a.title.localeCompare(b.title);
                    }
                    if (a.trackNumber === null) return 1;
                    if (b.trackNumber === null) return -1;
                    return a.trackNumber - b.trackNumber;
                    }
                );

            return missingTracks;
        } catch (error: any) {
            logger.debug(
                `[LIDARR] Failed to fetch missing tracks for album MBID ${albumMbid}: ${error?.message || error}`
            );
            return [];
        }
    }

    private async getTags(client: AxiosInstance): Promise<LidarrTag[]> {
        try {
            const response = await client.get("/api/v1/tag");
            return response.data || [];
        } catch (error: any) {
            if (isKeyRefused(error)) throw error;
            logger.error("[LIDARR] Failed to get tags:", error.message);
            return [];
        }
    }

    private async createTag(client: AxiosInstance, label: string): Promise<LidarrTag | null> {
        try {
            const response = await client.post("/api/v1/tag", { label });
            logger.debug(
                `[LIDARR] Created tag: ${label} (ID: ${response.data.id})`
            );
            return response.data;
        } catch (error: any) {
            if (isKeyRefused(error)) throw error;
            logger.error("[LIDARR] Failed to create tag:", error.message);
            return null;
        }
    }

    /**
     * The discovery tag's id, created when Lidarr has none. Looked up each time: a
     * remembered id outlives the tag when someone deletes it in Lidarr.
     */
    async getOrCreateDiscoveryTag(): Promise<number | null> {
        const client = await this.clientOrNull();
        if (!client) return null;
        // addAlbum needs the refusal, to fail by it; a caller asking for the tag alone gets no tag.
        return this.discoveryTagWith(client).catch((error) => {
            if (!isKeyRefused(error)) throw error;
            logger.debug("[LIDARR] Discovery tag not read: Lidarr refused the API key");
            return null;
        });
    }

    /** The tag's id; a refused API key throws, as an addAlbum that went on untagged would leave the artist unmarked. */
    private async discoveryTagWith(client: AxiosInstance): Promise<number | null> {
        try {
            const tags = await this.getTags(client);
            const existingTag = tags.find(
                (t) => t.label === DISCOVERY_TAG_LABEL
            );

            if (existingTag) {
                logger.debug(
                    `[LIDARR] Found existing discovery tag (ID: ${existingTag.id})`
                );
                return existingTag.id;
            }

            const newTag = await this.createTag(client, DISCOVERY_TAG_LABEL);
            if (newTag) {
                return newTag.id;
            }

            return null;
        } catch (error: any) {
            if (isKeyRefused(error)) throw error;
            logger.error(
                "[LIDARR] Failed to get/create discovery tag:",
                error.message
            );
            return null;
        }
    }

    /** Adds tags to an artist, keeping the ones it has: false when Lidarr is off or fails; a refused API key throws. */
    async addTagsToArtist(artistId: number, tagIds: number[]): Promise<boolean> {
        const client = await this.clientOrNull();
        return !!client && this.changeArtistTags(client, artistId, "add", (tags) => [...new Set([...tags, ...tagIds])]);
    }

    /** Takes tags off an artist, keeping the rest: false when Lidarr is off or fails; a refused API key throws. */
    async removeTagsFromArtist(artistId: number, tagIds: number[]): Promise<boolean> {
        const client = await this.clientOrNull();
        return !!client && this.untagArtist(client, artistId, tagIds);
    }

    private untagArtist(client: AxiosInstance, artistId: number, tagIds: number[]): Promise<boolean> {
        return this.changeArtistTags(client, artistId, "remove", (tags) => tags.filter((t) => !tagIds.includes(t)));
    }

    /** Writes the artist back with its tags changed and drops the cached artist list; a refused key throws. */
    private async changeArtistTags(
        client: AxiosInstance,
        artistId: number,
        verb: "add" | "remove",
        change: (tags: number[]) => number[],
    ): Promise<boolean> {
        try {
            const artist = (await client.get(`/api/v1/artist/${artistId}`)).data;
            const tags = change(artist.tags || []);
            await client.put(`/api/v1/artist/${artistId}`, { ...artist, tags });
            this.invalidateArtistCache();
            logger.debug(`[LIDARR] Artist ${artist.artistName} now has tags [${tags}]`);
            return true;
        } catch (error: any) {
            if (isKeyRefused(error)) throw error;
            logger.error(`[LIDARR] Failed to ${verb} tags on artist:`, error.message);
            return false;
        }
    }

    /**
     * The artists that still carry Discover's tag, read without changing anything. Null when Lidarr is not set up; an
     * error when it does not answer or its settings could not be read, so neither is read as "no artist is tagged".
     */
    async readDiscoveryTaggedArtists(): Promise<LidarrArtist[] | null> {
        const client = await this.clientOrThrowUnreadable();
        if (!client) return null;
        const tags: LidarrTag[] = (await client.get("/api/v1/tag")).data || [];
        const tag = tags.find((t) => t.label === DISCOVERY_TAG_LABEL);
        if (!tag) return [];
        const artists: LidarrArtist[] = (await client.get("/api/v1/artist")).data || [];
        return artists.filter((artist) => artist.tags?.includes(tag.id));
    }

    /** Takes the discovery tag off an artist, as when the user likes an album and the artist becomes owned. */
    async removeDiscoveryTagByMbid(artistMbid: string): Promise<boolean> {
        const client = await this.clientOrNull();
        if (!client) {
            return false;
        }

        try {
            const tagId = await this.discoveryTagWith(client);
            if (!tagId) {
                return false;
            }

            const artists = await this.artistsWith(client);
            const artist = artists.find(
                (a) => a.foreignArtistId === artistMbid
            );

            if (!artist) {
                logger.debug(
                    `[LIDARR] Artist ${artistMbid} not found in Lidarr`
                );
                return true; // Not an error - artist might not be in Lidarr
            }

            if (!artist.tags?.includes(tagId)) {
                logger.debug(
                    `[LIDARR] Artist ${artist.artistName} doesn't have discovery tag`
                );
                return true; // Already doesn't have tag
            }

            return await this.untagArtist(client, artist.id, [tagId]);
        } catch (error: any) {
            logger.error(
                "[LIDARR] Failed to remove discovery tag:",
                error.message
            );
            return false;
        }
    }

    /** Deletes an artist by Lidarr id. */
    async deleteArtistById(
        lidarrId: number,
        deleteFiles: boolean = true
    ): Promise<{ success: boolean; message: string }> {
        const unreadable = await this.ensureInitialized();
        if (unreadable) return { success: false, message: unreadable.message };
        const client = this.enabled ? this.client : null;
        if (!client) {
            return { success: false, message: "Lidarr not enabled" };
        }

        try {
            return await this.removeArtist(client, lidarrId, deleteFiles);
        } catch (error: any) {
            logger.error("[LIDARR] Delete artist by ID error:", error.message);
            return { success: false, message: error.message };
        }
    }

    // Deletes one artist so that it stays deleted. Lidarr adds an artist back when its own refresh saves the albums
    // ("Adding missing parent artist"), so the delete waits for any refresh of the artist, before and after, and counts
    // only once Lidarr has no artist with its MusicBrainz id.
    private async removeArtist(
        client: AxiosInstance,
        lidarrId: number,
        deleteFiles: boolean
    ): Promise<{ success: boolean; message: string }> {
        let artist: LidarrArtist;
        try {
            artist = (await client.get<LidarrArtist>(`/api/v1/artist/${lidarrId}`, { timeout: this.API_TIMEOUT_DEFAULT })).data;
        } catch (error: any) {
            if (error.response?.status === 404) return { success: true, message: ARTIST_ALREADY_REMOVED };
            throw error;
        }
        if (!(await this.waitForArtistRefresh(client, lidarrId))) {
            return { success: false, message: `Lidarr is still refreshing ${artist.artistName}, and would add it back if deleted now` };
        }
        await this.deleteResource(client, "artist", lidarrId, deleteFiles);
        this.invalidateArtistCache();
        if (!(await this.waitForArtistRefresh(client, lidarrId))) {
            return { success: false, message: `Lidarr is still refreshing ${artist.artistName} and may add it back` };
        }
        const mbid = artist.foreignArtistId;
        const { data: artists } = await client.get<LidarrArtist[]>("/api/v1/artist", { timeout: this.API_TIMEOUT_DEFAULT });
        if (mbid && artists.some((a) => a.foreignArtistId === mbid)) {
            return { success: false, message: `Lidarr added ${artist.artistName} back while refreshing it` };
        }
        return { success: true, message: "Artist deleted" };
    }

    /**
     * Waits until Lidarr has no refresh of this artist queued or running; false when one still is at the time limit.
     * Lidarr records a refresh of one artist, Kima's `{ artistId }` included, as `artistIds: [id]`.
     */
    private async waitForArtistRefresh(client: AxiosInstance, lidarrId: number): Promise<boolean> {
        const deadline = Date.now() + this.REFRESH_WAIT_LIMIT_MS;
        for (;;) {
            const refreshing = (await this.activeCommands(client, "RefreshArtist")).some((c) => (c.body?.artistIds ?? []).includes(lidarrId));
            if (!refreshing) return true;
            if (Date.now() >= deadline) return false;
            await new Promise((resolve) => setTimeout(resolve, this.REFRESH_POLL_MS));
        }
    }

    /**
     * Stop Lidarr's background searches (RSS, missing albums) grabbing an album. True once Lidarr is not watching
     * it: told (its 2xx lists the album unmonitored), no longer has it (unmonitor 500, album read 404), or is off.
     * False when Lidarr could not be told and has it, could not say or did not answer, or its settings were unreadable.
     */
    async unmonitorAlbum(albumId: number, run?: LidarrRun): Promise<boolean> {
        if (await this.ensureInitialized()) {
            if (run) run.silent = true;
            return false;
        }
        if (!this.enabled || !this.client) return true;
        try {
            await this.setAlbumMonitored(this.client, albumId, false);
            return true;
        } catch (error: any) {
            noteNoAnswer(error, run);
            // Only a 500, then a 404 on the read, says it is gone; a timeout's read would wait again.
            const gone = error.response?.status === 500 && await this.getAlbum(albumId).then(
                (album) => album === null,
                (lookupError) => {
                    noteNoAnswer(lookupError, run);
                    logger.debug(`[LIDARR] Could not read album ${albumId} after its unmonitor failed: ${lookupError.message}`);
                    return false;
                }
            );
            if (gone) logger.debug(`[LIDARR] Album ${albumId} is gone from Lidarr, so its unmonitor (${error.message}) is moot`);
            else logger.warn(`[LIDARR] Could not unmonitor album ${albumId}: ${error.message}`);
            return gone;
        }
    }

    /**
     * Sets Lidarr watching an album again, for a job that came to want it while it was being unmonitored. Never
     * throws: a watch it could not send is logged. With Lidarr off it sends nothing.
     */
    async monitorAlbum(albumId: number, run?: LidarrRun): Promise<void> {
        try {
            const unreadable = await this.ensureInitialized();
            if (unreadable) {
                if (run) run.silent = true;
                throw unreadable;
            }
            if (!this.enabled || !this.client) return;
            await this.setAlbumMonitored(this.client, albumId, true);
        } catch (error: any) {
            noteNoAnswer(error, run);
            logger.warn(`[LIDARR] Could not watch album ${albumId} again: ${error.message}`);
        }
    }

    /** Lidarr answers with the albums it changed; a 2xx that does not list this one as asked throws. */
    private async setAlbumMonitored(client: AxiosInstance, albumId: number, monitored: boolean): Promise<void> {
        const { data, status } = await client.put("/api/v1/album/monitor", { albumIds: [albumId], monitored });
        const told = Array.isArray(data) && data.some((album) => album?.id === albumId && album.monitored === monitored);
        if (!told) throw new Error(`Lidarr's ${status} reply did not list album ${albumId} with monitored: ${monitored}`);
    }

    /**
     * Delete a queue item; with blocklist Lidarr never grabs that release again, and unless skipRedownload it searches
     * for another. A 404 counts as success. Callers go through lidarrRemovals.removeFailedDownload.
     */
    async removeQueueItem(
        item: { id: number; title?: string },
        opts: { blocklist: boolean; skipRedownload: boolean; removeFromClient?: boolean; run?: LidarrRun }
    ): Promise<boolean> {
        const client = await this.requireClient();

        try {
            const { blocklist, skipRedownload, removeFromClient = true } = opts;
            await client.delete(`/api/v1/queue/${item.id}`, {
                params: { removeFromClient, blocklist, skipRedownload },
            });
            logger.debug(`[LIDARR] Removed from queue: ${item.title ?? item.id}`);
            return true;
        } catch (error: any) {
            if (error.response?.status === 404) {
                return true;
            }
            noteNoAnswer(error, opts.run);
            logger.error(
                `[LIDARR] Failed to remove queue item ${item.id}:`,
                error.response?.data || error.message
            );
            return false;
        }
    }

    /** Every item in Lidarr's download queue; throws when Lidarr cannot be read. */
    async getQueueItems(): Promise<LidarrQueueItem[]> {
        const client = await this.requireClient();

        return (await readQueue(client)).records;
    }

    /** Albums releasing within the date range for monitored artists, from Lidarr's calendar. */
    async getCalendar(
        startDate: Date,
        endDate: Date
    ): Promise<CalendarRelease[]> {
        await this.ensureInitialized();

        if (!this.client) {
            logger.debug("[LIDARR] Not configured - cannot fetch calendar");
            return [];
        }

        try {
            const start = startDate.toISOString().split("T")[0];
            const end = endDate.toISOString().split("T")[0];

            const response = await this.client.get(`/api/v1/calendar`, {
                params: {
                    start,
                    end,
                    includeArtist: true,
                },
            });

            const albums = response.data as LidarrAlbum[];
            const releases: CalendarRelease[] = albums.map(
                (album) => ({
                    id: album.id,
                    title: album.title,
                    artistName: album.artist?.artistName || "Unknown Artist",
                    artistId: album.artist?.id,
                    artistMbid: album.artist?.foreignArtistId,
                    albumMbid: album.foreignAlbumId,
                    releaseDate: album.releaseDate,
                    monitored: album.monitored,
                    grabbed: album.grabbed || false,
                    hasFile: album.statistics?.percentOfTracks === 100,
                    coverUrl:
                        album.images?.find(
                            (img: any) => img.coverType === "cover"
                        )?.remoteUrl || null,
                })
            );

            logger.debug(
                `[LIDARR] Calendar: Found ${releases.length} releases between ${start} and ${end}`
            );
            return releases;
        } catch (error: any) {
            logger.error(`[LIDARR] Failed to fetch calendar:`, error.message);
            return [];
        }
    }

    async getMonitoredArtists(): Promise<
        { id: number; name: string; mbid: string }[]
    > {
        await this.ensureInitialized();

        if (!this.client) {
            return [];
        }

        try {
            const response = await this.client.get(`/api/v1/artist`);
            const artists = response.data as LidarrArtist[];
            return artists
                .filter((artist) => artist.monitored)
                .map((artist) => ({
                    id: artist.id,
                    name: artist.artistName,
                    mbid: artist.foreignArtistId,
                }));
        } catch (error: any) {
            logger.error(
                `[LIDARR] Failed to fetch monitored artists:`,
                error.message
            );
            return [];
        }
    }

    /**
     * Everything the download watcher needs in one fetch: Lidarr's queue as it reports each item, and the albums it
     * holds in full. Null when Lidarr is off, paused, or any fetch fails: a partial snapshot would read as missing.
     * A fetch the address refused for its API key also marks `run`.
     */
    async getReconciliationSnapshot(run?: LidarrRun): Promise<ReconciliationSnapshot | null> {
        const client = await this.clientOrNull();
        if (!client || (await sourcePauseController.isPaused("lidarr"))) return null;

        try {
            const [queue, albumResponse] = await Promise.all([readQueue(client), client.get("/api/v1/album")]);
            if (!Array.isArray(albumResponse.data)) {
                throw new Error("album list is not an array");
            }
            if (!Array.isArray(queue?.records)) {
                throw new Error("queue response has no records");
            }

            const snapshot: ReconciliationSnapshot = {
                queue: new Map(),
                queueItems: queue.records,
                completeAlbumIds: new Set(),
                completeAlbumMbids: new Set(),
                fetchedAt: new Date(),
            };
            for (const item of snapshot.queueItems) {
                if (item.downloadId && !snapshot.queue.has(item.downloadId)) snapshot.queue.set(item.downloadId, item);
            }
            for (const album of albumResponse.data as LidarrAlbum[]) {
                if (!((album.statistics?.percentOfTracks ?? 0) >= 100)) continue;
                snapshot.completeAlbumIds.add(album.id);
                if (album.foreignAlbumId) snapshot.completeAlbumMbids.add(album.foreignAlbumId);
            }

            logger.debug(
                `[LIDARR] Snapshot fetched: ${snapshot.queue.size} queue items, ${snapshot.completeAlbumIds.size} complete albums`
            );
            return snapshot;
        } catch (error: any) {
            logger.warn(`[LIDARR] Snapshot skipped this cycle: ${error.message}`);
            // A refused key is told to `run`, so its checks fail the jobs waiting on Lidarr instead of waiting on.
            if (isKeyRefused(error)) noteNoAnswer(error, run);
            return null;
        }
    }
}

/**
 * Lidarr's state for one watcher cycle. An album counts only when Lidarr holds
 * every track of it, matched by Lidarr's album id or its MusicBrainz id.
 */
export interface ReconciliationSnapshot {
    /** One record per download; a download covering several albums has one per album in `queueItems`. */
    queue: Map<string, LidarrQueueItem>;
    queueItems: LidarrQueueItem[];
    completeAlbumIds: Set<number>;
    completeAlbumMbids: Set<string>;
    fetchedAt: Date;
}

/** Whether Lidarr holds every track of this album. */
export function albumComplete(
    snapshot: ReconciliationSnapshot,
    album: { lidarrAlbumId?: number | null; mbid?: string | null }
): boolean {
    return (
        (!!album.lidarrAlbumId && snapshot.completeAlbumIds.has(album.lidarrAlbumId)) ||
        (!!album.mbid && snapshot.completeAlbumMbids.has(album.mbid))
    );
}

/** How far a queued download has got, 0-100; unknown until Lidarr reports its size. */
export function downloadProgress(item: LidarrQueueItem): number | undefined {
    if (!item.size || item.size <= 0 || item.sizeleft === undefined) return undefined;
    return Math.round(((item.size - item.sizeleft) / item.size) * 100);
}

interface CalendarRelease {
    id: number;
    title: string;
    artistName: string;
    artistId?: number;
    artistMbid?: string;
    albumMbid: string;
    releaseDate: string;
    monitored: boolean;
    grabbed: boolean;
    hasFile: boolean;
    coverUrl: string | null;
}

export const lidarrService = new LidarrService();

// A saved change to what Lidarr is reached with makes it read the settings again.
onSystemSettingsChange(
    "lidarr",
    ["lidarrEnabled", "lidarrUrl", "lidarrApiKey", "lidarrQualityProfileId", "lidarrMetadataProfileId"],
    () => lidarrService.reinitialize(),
);

/** The track files Lidarr imported from one download, each with its album. */
export async function getImportedFiles(lidarrUrl: string, apiKey: string, downloadId: string): Promise<LidarrHistoryRecord[]> {
    const client = createLidarrClient(lidarrUrl, apiKey);
    const files: LidarrHistoryRecord[] = [];
    for (let page = 1; ; page++) {
        const { data } = await client.get<{ records: LidarrHistoryRecord[]; totalRecords: number }>("/api/v1/history", {
            params: { page, pageSize: 1000, eventType: 3, downloadId },
        });
        files.push(...(data.records ?? []));
        if (!data.records?.length || files.length >= data.totalRecords) return files;
    }
}

/** Lidarr's history of one event type since `since`, with album and artist attached. */
export async function getHistorySince(
    lidarrUrl: string,
    apiKey: string,
    since: Date,
    eventType: number
): Promise<LidarrHistoryRecord[]> {
    const { data } = await createLidarrClient(lidarrUrl, apiKey).get<LidarrHistoryRecord[]>("/api/v1/history/since", {
        params: { date: since.toISOString(), eventType, includeAlbum: true, includeArtist: true },
    });
    return data;
}

