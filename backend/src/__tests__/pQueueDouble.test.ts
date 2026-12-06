/**
 * Jest's p-queue double (src/__mocks__/p-queue.cjs) keeps p-queue 9.1.0's signal rules: a waiting task whose signal
 * has aborted never runs, and a running task's caller is answered at the abort while the task runs on outside the slot.
 */
import PQueue from "p-queue";

/** A task that runs until the test lets it go, saying when it started and when it ended. */
function heldTask() {
    let release!: (value: string) => void;
    const state = { started: false, ended: false, signal: undefined as AbortSignal | undefined };
    const fn = async ({ signal }: { signal?: AbortSignal } = {}) => {
        state.started = true;
        state.signal = signal;
        const value = await new Promise<string>((resolve) => { release = resolve; });
        state.ended = true;
        return value;
    };
    return { fn, state, release: (value = "done") => release(value) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Test-only drain on the double: onIdle, and every task still running after its caller was answered. */
const allSettled = (queue: PQueue) => (queue as unknown as { onAllSettled(): Promise<void> }).onAllSettled();

it("runs a task with no signal in its turn and answers with its result", async () => {
    const queue = new PQueue({ concurrency: 1 });
    const first = heldTask();
    const second = heldTask();

    const firstDone = queue.add(first.fn);
    const secondDone = queue.add(second.fn);
    await tick();

    expect([first.state.started, second.state.started]).toEqual([true, false]);
    first.release("one");
    expect(await firstDone).toBe("one");
    await tick();
    expect(second.state.started).toBe(true);
    second.release("two");
    expect(await secondDone).toBe("two");
    await queue.onIdle();
});

it("hands the task its signal", async () => {
    const queue = new PQueue({ concurrency: 1 });
    const signal = new AbortController().signal;
    const task = heldTask();

    const done = queue.add(task.fn, { signal });
    await tick();
    task.release();
    await done;

    expect(task.state.signal).toBe(signal);
});

it("never runs a waiting task whose signal aborted, rejects it with the reason, and moves the slot on", async () => {
    const queue = new PQueue({ concurrency: 1 });
    const holder = heldTask();
    const stopped = heldTask();
    const after = heldTask();
    const stop = new AbortController();
    const reason = new Error("stopped while waiting");

    const holderDone = queue.add(holder.fn);
    const stoppedDone = queue.add(stopped.fn, { signal: stop.signal });
    const afterDone = queue.add(after.fn);
    await tick();
    stop.abort(reason);
    holder.release();
    await holderDone;

    await expect(stoppedDone).rejects.toBe(reason);
    await tick();
    expect(stopped.state.started).toBe(false);
    expect(after.state.started).toBe(true);
    after.release();
    await afterDone;
});

it("answers a running task's caller at the abort and frees its slot then, while the task runs on to its end", async () => {
    const queue = new PQueue({ concurrency: 1 });
    const running = heldTask();
    const next = heldTask();
    const stop = new AbortController();
    const reason = new Error("stopped while running");

    const runningDone = queue.add(running.fn, { signal: stop.signal });
    const nextDone = queue.add(next.fn);
    await tick();
    stop.abort(reason);

    await expect(runningDone).rejects.toBe(reason);
    await tick();
    expect(next.state.started).toBe(true);
    expect(running.state.ended).toBe(false);
    next.release();
    await nextDone;
    await queue.onIdle();
    expect(running.state.ended).toBe(false);

    running.release();
    await allSettled(queue);
    expect(running.state.ended).toBe(true);
});

it("answers with the task's own result when it ends before its signal aborts", async () => {
    const queue = new PQueue({ concurrency: 1 });
    const stop = new AbortController();
    const task = heldTask();

    const done = queue.add(task.fn, { signal: stop.signal });
    await tick();
    task.release("kept");

    expect(await done).toBe("kept");
    stop.abort(new Error("too late"));
    await queue.onIdle();
});

it("waits, from the class, for a task running on in a queue the test cannot reach", async () => {
    const running = heldTask();
    const stop = new AbortController();
    const unreachable = () => new PQueue({ concurrency: 1 }).add(running.fn, { signal: stop.signal });

    const done = unreachable();
    await tick();
    stop.abort(new Error("stopped"));
    try {
        await expect(done).rejects.toThrow("stopped");
    } finally {
        setImmediate(() => running.release());
    }
    await (PQueue as unknown as { onAllSettled(): Promise<void> }).onAllSettled();

    expect(running.state.ended).toBe(true);
});
