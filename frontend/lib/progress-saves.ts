/**
 * Progress saves for the item playing (an audiobook or a podcast episode). A save counts as done only once the server
 * took it. Interface: `createProgressSaves().run(flow)`, one call per save the player wants made.
 * - A failed save is tried again at the same position; an unfinished save at the position last saved is not sent.
 * - A normal save of an item at its end is held while a finished save of it is out or being sent again.
 * - Only a failed finished save is kept: sent again while its item is at its end, or, once another item plays, with
 *   the next save, until taken, refused (4xx other than 401, 408, 429; `failed` hears it) or a newer save worked.
 */

/** One progress save, as the two kinds of item differ in it. */
interface SaveFlow<T> {
    id: string;
    /** The caller asked for this save to be a finished one. */
    asked: boolean;
    /** The item sits at its end. */
    atEnd: boolean;
    /** Where the item is. */
    position: number;
    /** An unfinished save at zero is skipped (podcasts; a book's first save is sent unless playback failed). */
    skipAtZero: boolean;
    /** Sends the save. A failed finished save is sent again later through this same call. */
    send: (finishing: boolean) => Promise<T>;
    /** The server took the save. Also called when a failed finished save is finally taken. */
    saved: (answer: T, finishing: boolean) => void;
    /** The save failed. Also called when a failed finished save is sent again and the server refuses it. */
    failed: (err: unknown) => void;
}

export interface ProgressSaves {
    /** Runs one save. Never throws: the flow's `failed` hears every failure. */
    run<T>(flow: SaveFlow<T>): Promise<void>;
}

/** The server answered 404: the item is gone. */
export const isNotFound = (err: unknown) => (err as { status?: number } | null)?.status === 404;

/** The server answered 4xx, other than an expired session, a timeout or a rate limit: sending it again cannot work. */
const isRefused = (err: unknown) => {
    const status = (err as { status?: number } | null)?.status;
    return typeof status === "number" && status >= 400 && status < 500 && ![401, 408, 429].includes(status);
};

/** One finished save: the identity a failure checks before it gives the mark back, and how to send it again. */
interface FinishedSave {
    id: string;
    /** The order saves began in: a save that began later is newer. */
    seq: number;
    resend: () => Promise<unknown>;
    /** The flow's failure, told when a resend is refused, as a refused first send is. */
    failed: (err: unknown) => void;
    /** Out again right now: not sent a second time, and not counted as waiting. */
    sending?: boolean;
}

interface SaveMarks {
    /** The finished save last made or in flight. While its item sits at its end, a normal save would undo it. */
    finished: FinishedSave | null;
    /** Failed finished saves, one per item. */
    retries: Map<string, FinishedSave>;
    /** The position last saved (or being saved), with its item, so another item's first save is never skipped. */
    last: { id: string; time: number } | null;
    /** Counts saves as they begin. */
    seq: number;
    /** For each item, the order number of the newest save the server took. */
    taken: Map<string, number>;
}

/** A normal save of an item at its end is held while a finished save of it is out or being sent again. */
function holdsAtEnd(marks: SaveMarks, id: string, atEnd: boolean) {
    return atEnd && (marks.finished?.id === id || marks.retries.get(id)?.sending === true);
}

/**
 * Claims the finished mark for a save that goes out as finished (asked to be, or retrying one that failed at the end):
 * it becomes the mark held in `marks.finished`. A save scrubbed back from the end drops its item's failed retry.
 */
function claimFinishedMark(
    marks: SaveMarks,
    id: string,
    seq: number,
    asked: boolean,
    atEnd: boolean,
    resend: () => Promise<unknown>,
    failed: (err: unknown) => void
): FinishedSave | null {
    const earlier = marks.retries.get(id);
    if (!asked && !atEnd) marks.retries.delete(id); // scrubbed back from the end
    if (!asked && !(atEnd && earlier && !earlier.sending)) return null;
    return (marks.finished = { id, seq, resend, failed });
}

/**
 * Settles a save that began as number `seq`. A save that worked ends any older failed finished save of its item. A
 * finished save that failed, if no later finished save has taken over, is given back and kept for a retry, unless the
 * server refused it.
 */
function settleSave(
    marks: SaveMarks,
    id: string,
    seq: number,
    finished: FinishedSave | null,
    outcome: "taken" | "failed" | "refused"
) {
    if (outcome === "taken") {
        marks.taken.set(id, Math.max(seq, marks.taken.get(id) ?? 0));
        const earlier = marks.retries.get(id);
        if (earlier && earlier.seq < seq) marks.retries.delete(id);
    } else if (finished && marks.finished === finished) {
        marks.finished = null;
        if (outcome === "failed" && (marks.taken.get(id) ?? 0) < finished.seq) marks.retries.set(id, finished);
    }
}

/** Sends again each failed finished save of an item no longer playing, until it is taken or refused. */
function resendStrandedSaves(marks: SaveMarks, playingId: string) {
    for (const stranded of marks.retries.values()) {
        if (stranded.id === playingId || stranded.sending) continue;
        stranded.sending = true;
        // Only the entry still held may be settled: a newer save of the item replaces or removes it.
        stranded.resend().then(
            () => {
                if (marks.retries.get(stranded.id) === stranded) marks.retries.delete(stranded.id);
            },
            (err) => {
                if (marks.retries.get(stranded.id) !== stranded) return;
                if (!isRefused(err)) {
                    stranded.sending = false;
                    return;
                }
                marks.retries.delete(stranded.id);
                stranded.failed(err);
            }
        );
    }
}

export function createProgressSaves(): ProgressSaves {
    const marks: SaveMarks = { finished: null, retries: new Map(), last: null, seq: 0, taken: new Map() };

    async function run<T>(flow: SaveFlow<T>) {
        const { id } = flow;
        resendStrandedSaves(marks, id);
        if (!flow.asked && holdsAtEnd(marks, id, flow.atEnd)) return;

        const seq = ++marks.seq;
        const resend = () => flow.send(true).then((answer) => flow.saved(answer, true));
        const finishedSave = claimFinishedMark(marks, id, seq, flow.asked, flow.atEnd, resend, flow.failed);
        const finishing = finishedSave !== null;

        if (!finishing) {
            if (flow.skipAtZero && flow.position <= 0) return;
            if (marks.last?.id === id && marks.last.time === flow.position) return;
        }
        const mine = (marks.last = { id, time: flow.position });

        try {
            const answer = await flow.send(finishing);
            settleSave(marks, id, seq, finishedSave, "taken");
            flow.saved(answer, finishing);
        } catch (err) {
            settleSave(marks, id, seq, finishedSave, isRefused(err) ? "refused" : "failed");
            // A save that failed is not done: its position is free to be tried again.
            if (marks.last === mine) marks.last = null;
            flow.failed(err);
        }
    }

    return { run };
}
