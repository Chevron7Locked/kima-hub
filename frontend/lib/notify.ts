import { api } from "@/lib/api";

interface NotifyOptions {
    message?: string;
    href?: string;
    /** What a repeat replaces. Without one, the title is the key. */
    groupKey?: string;
}

type Body = Parameters<typeof api.createNotification>[0];
type Pending = { body: Body; failures: number };

const RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000];
// Rows waiting for the server to answer, by the key it groups them under: a repeat replaces the row.
const unrecorded = new Map<string, Pending>();

// A refusal the server will give again (a 4xx other than timeout or too-many-requests) is not worth a retry.
export function worthRetrying(err: unknown) {
    const status = (err as { status?: number } | null)?.status;
    return status === undefined || status >= 500 || status === 408 || status === 429;
}

// The last POST of each key not yet settled: the next one waits for it, so the server's last write is the newest row.
const inFlight = new Map<string, Promise<void>>();

function post(key: string, entry: Pending) {
    const run = (inFlight.get(key) ?? Promise.resolve()).then(() => {
        if (unrecorded.get(key) !== entry) return;
        return api.createNotification(entry.body).then(
            () => { if (unrecorded.get(key) === entry) unrecorded.delete(key); },
            (err) => {
                if (unrecorded.get(key) !== entry) return;
                const delay = RETRY_DELAYS_MS[entry.failures++];
                if (delay === undefined || !worthRetrying(err)) {
                    unrecorded.delete(key);
                    console.error(`Could not record "${entry.body.title}" in notifications:`, err);
                    return;
                }
                setTimeout(() => post(key, entry), delay);
            },
        );
    }).catch((err) => console.error("Notification send failed:", err));
    inFlight.set(key, run);
    run.then(() => { if (inFlight.get(key) === run) inFlight.delete(key); });
}

/** Drops rows still waiting, so a person who signed out does not leave them for the next one. */
export function forgetUnrecordedNotifications() {
    unrecorded.clear();
}

function send(type: "error" | "system", title: string, opts?: NotifyOptions) {
    const shortTitle = title.slice(0, 120);
    const groupKey = opts?.groupKey?.slice(0, 120);
    const key = groupKey ?? shortTitle;
    const entry: Pending = {
        body: { type, title: shortTitle, message: opts?.message?.slice(0, 500), href: opts?.href, groupKey },
        failures: 0,
    };
    unrecorded.set(key, entry);
    post(key, entry);
}

// Outcomes go to the notification tray: one row per group key (the title when none is given), so a repeat replaces it.
// A row the server could not take is sent again, with backoff, until it answers or the tries run out.
export const notify = {
    error: (title: string, opts?: NotifyOptions) => send("error", title, opts),
    info: (title: string, opts?: NotifyOptions) => send("system", title, opts),
};
