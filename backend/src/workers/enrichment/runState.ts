/**
 * The enrichment scheduler's run state.
 *
 * One mode, changed only through the moves below. The control channel, the start and stop calls, the cycle's
 * admission and the phase loop all go through them:
 *
 *   running   cycles are admitted and run to the end
 *   paused    an operator's pause: no cycle starts and a running one halts at its next phase
 *   stopping  a stop is asked and not yet seen by a cycle; the next look at the run state settles it
 *   stopped   a stop was seen: only a wake request or an operator's start lets a cycle through
 *
 * A stop is never lost: wherever it is seen (admission, a phase boundary, the stored state), it settles to
 * `stopped`, so a stop that lands mid-cycle holds against the next timer tick.
 *
 * A cycle that a wake request let through a stop (a person ran enrichment by hand) runs to its end: the stop it was
 * let through is not a reason to halt it. A stop that arrives during it halts it like any other.
 *
 * Beside the mode are facts that are not modes: whether a cycle is in flight, which phase it is inside, whether a wake
 * request is waiting, whether the stop warning was already given, and whether the worker is closed (the latch that
 * ends the timer chain). The module holds no Redis, timers or workers; the scheduler does the talking and asks here
 * which move to make.
 */

export type RunMode = "running" | "paused" | "stopping" | "stopped";

export interface RunState {
    mode(): RunMode;
    /** A cycle of this process is between `beginCycle` and `endCycle`. */
    cycleInFlight(): boolean;
    /** A trigger asked for a cycle now and no cycle has taken the request yet. */
    wakeRequested(): boolean;
    /** The stop warning was given for the current stop. */
    stopWarned(): boolean;
    /** The worker was closed and has not been opened again: the timer chain must end. */
    isClosed(): boolean;

    // Moves from the control channel (another process asks).
    /** running -> paused. Never lifts or cancels a stop. */
    pause(): void;
    /** paused -> running. Never lifts or cancels a stop. */
    resume(): void;
    /** Any mode -> stopping. */
    stop(): void;

    // Moves the scheduler makes when it sees the stored state.
    /** The stored state says paused, and this process missed the message: running -> paused. */
    adoptPause(): void;
    /** A stop was seen and acted on (admission, a phase boundary, or the stored state): any mode -> stopped. */
    settleStop(): void;

    // Moves from an operator's start and the worker's own lifetime.
    /** An operator's start lifts a stop or a pause: any mode -> running, and the stop warning is re-armed. */
    start(): void;
    /** The worker opens: running, or paused when a stored operator pause is being honoured. Reopens a closed worker. */
    open(options: { paused: boolean }): void;
    /** The worker closes: the timer chain ends. The mode is left as it was. */
    close(): void;

    // Wake requests (a trigger asks for one cycle now, past the minimum interval and a stop).
    requestWake(): void;
    takeWake(): void;

    // One cycle at a time in this process.
    /** The cycle took the lock and starts: the in-flight slot is held until `endCycle`. */
    beginCycle(): void;
    endCycle(): void;
    /** Resolves when the cycle now in flight ends, or at once when none is. A later cycle is not waited for. */
    cycleSettled(): Promise<void>;
    /** The phase the cycle is inside now, or null between phases and when no cycle runs. */
    phase(): string | null;
    enterPhase(name: string): void;
    /**
     * Clears the phase only when it is still `name`: a cycle abandoned after the stop wait cannot clear the phase of
     * one that started since.
     */
    leavePhase(name: string): void;

    // Questions the cycle asks.
    /** Whether a cycle may go past the stop check: not while stopped, unless it was woken. */
    admitsCycle(): boolean;
    /**
     * Whether a cycle that is running should stop its work now: paused, or stopping, or stopped by a stop that came
     * after the cycle began. A cycle a wake request let through a stop is not halted by that stop.
     */
    haltRequested(): boolean;
    /** Periodic cleanup runs only while the worker runs, never during a pause or stop. */
    mayDoHousekeeping(): boolean;

    markStopWarned(): void;
}

export function createRunState(): RunState {
    let mode: RunMode = "running";
    let inFlight = false;
    let wake = false;
    let warned = false;
    let closed = false;
    // The cycle in flight began while the worker was stopped, let through by a wake request. Cleared by a new stop.
    let pastStop = false;
    let phase: string | null = null;
    // Resolves the settle promise of the cycle in flight; null while none runs.
    let settle: (() => void) | null = null;
    let settled: Promise<void> = Promise.resolve();

    return {
        mode: () => mode,
        cycleInFlight: () => inFlight,
        wakeRequested: () => wake,
        stopWarned: () => warned,
        isClosed: () => closed,

        pause() {
            if (mode === "running") mode = "paused";
        },
        resume() {
            if (mode === "paused") mode = "running";
        },
        stop() {
            pastStop = false;
            mode = "stopping";
        },

        adoptPause() {
            if (mode === "running") mode = "paused";
        },
        settleStop() {
            // A stop already settled has its warning; a new stop gets its own.
            if (mode !== "stopped") warned = false;
            // The stop wins over a request still waiting: left set, it would run a cycle past the stop at the next
            // tick.
            wake = false;
            // A stop settled while a hand-run cycle is in flight is a new stop for that cycle too.
            pastStop = false;
            mode = "stopped";
        },

        start() {
            mode = "running";
            warned = false;
        },
        open({ paused }) {
            closed = false;
            mode = paused ? "paused" : "running";
            warned = false;
        },
        close() {
            closed = true;
        },

        requestWake() {
            wake = true;
        },
        takeWake() {
            wake = false;
        },

        beginCycle() {
            inFlight = true;
            pastStop = mode === "stopped";
            settled = new Promise<void>((resolve) => {
                settle = resolve;
            });
        },
        endCycle() {
            inFlight = false;
            pastStop = false;
            phase = null;
            settle?.();
            settle = null;
        },
        cycleSettled: () => settled,
        phase: () => phase,
        enterPhase(name) {
            phase = name;
        },
        leavePhase(name) {
            if (phase === name) phase = null;
        },

        admitsCycle() {
            return mode !== "stopped" || wake;
        },
        haltRequested: () => (mode === "stopped" ? !pastStop : mode !== "running"),
        mayDoHousekeeping: () => mode === "running",

        markStopWarned() {
            warned = true;
        },
    };
}
