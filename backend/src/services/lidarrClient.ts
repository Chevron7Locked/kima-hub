/**
 * The one way Kima connects to Lidarr. Every request is counted and timed, with
 * ids in the path folded so each album does not become its own metric series.
 * A reply counts as Lidarr's only with its marks: a 2xx carries `X-Application-Version`, an error is a JSON
 * object with a string `message` (or a validation 400's list of `errorMessage`). Any other reply (a proxy with no
 * route to Lidarr, or a refused API key) is a fault with no `response`, as if nothing had answered, and counts as
 * failed. A 401 or 403 from the address, Lidarr's own or not, also carries `keyRefused` (`isKeyRefused`), so a caller
 * that must tell a wrong key from an outage reads the field, not the text.
 */

import axios, { AxiosError, AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import { lidarrApiCallsTotal, lidarrApiDuration } from "../utils/metrics";

export const NOT_LIDARR = "ERR_NOT_LIDARR";

const refusesKey = (status: number | undefined) => status === 401 || status === 403;

/**
 * The fault for a reply that is not Lidarr's. It names the status only: the reply may echo the API key. A 401 or 403
 * is read as a refused API key (Lidarr's own wrong-key 401 has no body); it still carries no `response`.
 */
function unmarkedReplyFault(response: AxiosResponse): AxiosError {
    const keyRefused = refusesKey(response.status);
    const fault = new AxiosError(
        keyRefused
            ? `The address answered ${response.status}: check the Lidarr API key`
            : `The address answered ${response.status}, but not as Lidarr`,
        NOT_LIDARR,
        response.config,
        response.request
    );
    if (keyRefused) (fault as KeyRefusedError).keyRefused = true;
    return fault;
}

type KeyRefusedError = AxiosError & { keyRefused: true };

/** Whether the address answered 401 or 403: the API key is refused, which no wait mends. */
export function isKeyRefused(error: unknown): error is KeyRefusedError {
    return error instanceof AxiosError && (error as Partial<KeyRefusedError>).keyRefused === true;
}

/** Whether a call failed because the address answered without Lidarr's marks; its message says why, with the status. */
export function isNotLidarrsReply(error: unknown): error is AxiosError {
    return error instanceof AxiosError && error.code === NOT_LIDARR;
}

function hasLidarrsMessage(data: unknown): boolean {
    const hasString = (value: unknown, key: string) =>
        typeof value === "object" && value !== null && typeof (value as Record<string, unknown>)[key] === "string";
    // Lidarr's validation 400s are a list of `{errorMessage}`; its other errors are one `{message}`.
    return Array.isArray(data) ? data.length > 0 && data.every((item) => hasString(item, "errorMessage")) : hasString(data, "message");
}

export function isLidarrConfigured<
    T extends { lidarrEnabled?: boolean | null; lidarrUrl?: string | null; lidarrApiKey?: string | null }
>(settings: T | null | undefined): settings is T & { lidarrUrl: string; lidarrApiKey: string } {
    return !!(settings?.lidarrEnabled && settings.lidarrUrl && settings.lidarrApiKey);
}

export function createLidarrClient(baseURL: string, apiKey: string, timeout = 30_000): AxiosInstance {
    const client = axios.create({
        baseURL: baseURL.replace(/\/+$/, ""),
        timeout,
        headers: { "X-Api-Key": apiKey },
    });
    const started = new WeakMap<object, number>();
    const record = (config: InternalAxiosRequestConfig | undefined, status: "success" | "failed") => {
        if (!config) return;
        const endpoint = (config.url ?? "").split("?")[0].replace(/\/\d+(?=\/|$)/g, "/:id");
        lidarrApiCallsTotal.inc({ endpoint, status });
        const start = started.get(config);
        if (start !== undefined) lidarrApiDuration.observe({ endpoint }, (Date.now() - start) / 1000);
    };
    client.interceptors.request.use((config) => {
        started.set(config, Date.now());
        return config;
    });
    client.interceptors.response.use(
        (response) => {
            if (!response.headers?.["x-application-version"]) {
                record(response.config, "failed");
                return Promise.reject(unmarkedReplyFault(response));
            }
            record(response.config, "success");
            return response;
        },
        (error) => {
            record(error.config, "failed");
            if (error.response && !hasLidarrsMessage(error.response.data)) {
                return Promise.reject(unmarkedReplyFault(error.response));
            }
            if (error instanceof AxiosError && refusesKey(error.response?.status)) (error as KeyRefusedError).keyRefused = true;
            return Promise.reject(error);
        }
    );
    return client;
}
