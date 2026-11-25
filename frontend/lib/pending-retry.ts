/** The code a pending-song retry answers with, beside its text, when Soulseek has no files for the song (404). */
const NO_SOURCES_CODE = "NO_SOURCES";

export interface RetryNotice {
    title: string;
    message?: string;
    /**
     * True when Soulseek simply has nothing for the song: an answer, not a fault, so not worth an error in the console.
     */
    expected?: boolean;
}

/**
 * What to tell the person when retrying pending songs fails: no Soulseek files (404 `NO_SOURCES`), Soulseek not
 * answering (502, reason in `error`), or anything else. The code is read, never the server's words.
 */
export function retryNotice(error: unknown, generic: string): RetryNotice {
    const { status, data } = (error ?? {}) as { status?: number; data?: { code?: unknown; message?: unknown; error?: unknown } };
    if (status === 404 && data?.code === NO_SOURCES_CODE) {
        return { title: "track not found on soulseek", message: typeof data.message === "string" ? data.message : undefined, expected: true };
    }
    if (status === 502) {
        return { title: "soulseek is not answering", message: typeof data?.error === "string" ? data.error : undefined };
    }
    return { title: generic };
}
