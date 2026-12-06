/** CJS mock for p-queue (pure ESM package incompatible with Jest's CJS runner).
 * Provides the minimal PQueue API the services use, keeping p-queue 9.1.0's rules: at most `concurrency` functions
 * run at once and the rest wait in order, raising `concurrency` starts waiting ones at once, `clear` drops the waiting
 * ones (their promises never settle), and onIdle waits for every one still running or waiting. Each function is
 * called with `{ signal }`. A waiting one whose signal has aborted when its turn comes never runs, and its promise
 * rejects with the signal's reason. A running one's promise rejects with the reason when the signal aborts, and its
 * slot frees then, so onIdle no longer waits for it while it runs on. `onAllSettled`, not in p-queue and for tests
 * only, waits as onIdle does and for those too; `PQueue.onAllSettled()` does so for every queue made, including ones
 * a test cannot reach. No intervals, priorities or timeouts. */
class PQueue {
    static made = new Set();

    static async onAllSettled() {
        await Promise.all([...PQueue.made].map((queue) => queue.onAllSettled()));
    }

    constructor(opts = {}) {
        PQueue.made.add(this);
        this.pending = 0;
        this.waiting = [];
        this.idle = [];
        this.running = new Set();
        this.limit = opts.concurrency ?? Infinity;
    }

    get concurrency() {
        return this.limit;
    }

    set concurrency(value) {
        this.limit = value;
        this.next();
    }

    get size() {
        return this.waiting.length;
    }

    add(fn, options = {}) {
        const { signal } = options;
        return new Promise((resolve, reject) => {
            this.waiting.push(() => {
                this.pending++;
                let unwatch = () => {};
                Promise.resolve()
                    .then(() => {
                        signal?.throwIfAborted();
                        const ran = Promise.resolve(fn({ signal }));
                        this.track(ran);
                        if (!signal) return ran;
                        const stopped = new Promise((_resolve, rejectStopped) => {
                            const onAbort = () => rejectStopped(signal.reason);
                            signal.addEventListener("abort", onAbort, { once: true });
                            unwatch = () => signal.removeEventListener("abort", onAbort);
                        });
                        return Promise.race([ran, stopped]);
                    })
                    .then(resolve, reject)
                    .finally(() => {
                        unwatch();
                        this.pending--;
                        this.next();
                    });
            });
            // Started on a later tick, as the real queue does.
            Promise.resolve().then(() => this.next());
        });
    }

    /** Keeps `ran` in `running` until it settles, for onAllSettled. */
    track(ran) {
        const settled = ran.then(() => undefined, () => undefined);
        this.running.add(settled);
        void settled.then(() => this.running.delete(settled));
    }

    next() {
        while (this.pending < this.limit && this.waiting.length > 0) this.waiting.shift()();
        if (this.pending === 0 && this.waiting.length === 0) {
            for (const done of this.idle.splice(0)) done();
        }
    }

    // Nothing here reorders waiting functions.
    setPriority() {}

    onIdle() {
        if (this.pending === 0 && this.waiting.length === 0) return Promise.resolve();
        return new Promise((resolve) => this.idle.push(resolve));
    }

    async onAllSettled() {
        while (this.pending > 0 || this.waiting.length > 0 || this.running.size > 0) {
            await this.onIdle();
            await Promise.all([...this.running]);
        }
    }

    clear() {
        this.waiting = [];
    }
}

module.exports = PQueue;
module.exports.default = PQueue;
