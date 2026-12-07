/**
 * The reason a failed download shows a person, from the error that failed it. An error written for a person
 * (`UserFacingError`, `ConfigurationError`, `IntegrationError`, Lidarr's `AcquisitionError`) keeps its text. A fault
 * of this machine (a full, read-only or refused disk, a folder where the file goes, no file handles left, a file name
 * too long) says so. With the source named, a connection fault says
 * the source could not be reached, an aborted request that it took too long, and an HTTP error gives its status.
 * An address that answered but is not Lidarr keeps the Lidarr client's own text: the status, never the reply.
 * Anything else is `UNEXPECTED_FAILURE`.
 * The raw error is not kept, so a caller logs it before it calls `failureReason`.
 */
import { ConfigurationError, IntegrationError, UserFacingError } from "../../utils/errors";
import { AcquisitionError } from "../lidarr";
import { isNotLidarrsReply } from "../lidarrClient";

export const UNEXPECTED_FAILURE = "Something went wrong on the server; the log has the details";

/** Why a Lidarr start that found its job settled or removed answers failure; acquisition reads it as a stop. */
export const JOB_GONE = "The download was cancelled or removed while it was starting";

const CONNECTION_FAULTS = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ECONNABORTED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
]);

const LOCAL_FAULTS = new Map<string, string>([
    ["ENOSPC", "The disk is full"],
    ["EDQUOT", "The disk is full"],
    ["EROFS", "The disk is read-only"],
    ["EACCES", "Kima is not allowed to write the file"],
    ["EPERM", "Kima is not allowed to write the file"],
    ["EISDIR", "A folder is in the way of the file"],
    ["EMFILE", "The server has too many files open"],
    ["ENFILE", "The server has too many files open"],
    ["ENAMETOOLONG", "The file name is too long for the disk"],
]);

/** A download source's name as the person reads it; named in the reason when its request failed. */
export type SourceLabel = "Lidarr" | "Soulseek";

export function failureReason(error: unknown, source?: SourceLabel): string {
    if (
        error instanceof UserFacingError ||
        error instanceof ConfigurationError ||
        error instanceof IntegrationError ||
        error instanceof AcquisitionError ||
        isNotLidarrsReply(error)
    ) {
        return error.message;
    }
    if (typeof error !== "object" || error === null) return UNEXPECTED_FAILURE;
    const errorCode = (error as { code?: unknown }).code;
    const localFault = typeof errorCode === "string" ? LOCAL_FAULTS.get(errorCode) : undefined;
    if (localFault) return localFault;
    if (!source) return UNEXPECTED_FAILURE;
    const { code, name, isAxiosError, response } = error as {
        code?: unknown;
        name?: unknown;
        isAxiosError?: unknown;
        response?: any;
    };
    if (isAxiosError === true && typeof response?.status === "number") {
        return `${source} answered with an error (HTTP ${response.status})`;
    }
    if (typeof code === "string" && CONNECTION_FAULTS.has(code)) return `${source} could not be reached`;
    if (name === "AbortError" || name === "TimeoutError") return `${source} took too long to answer`;
    return UNEXPECTED_FAILURE;
}
