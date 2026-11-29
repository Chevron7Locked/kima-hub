/** CJS mock for p-queue (pure ESM package incompatible with Jest's CJS runner).
 * Provides the minimal PQueue API the services use, keeping the real queue's rules: at most `concurrency` functions
 * run at once and the rest wait in order, raising `concurrency` starts waiting ones at once, `clear` drops the waiting
 * ones (their promises never settle), and onIdle waits for every one still running or waiting. No intervals or
 * priorities. */
class PQueue {
    constructor(opts = {}) {
        this.pending = 0;
        this.waiting = [];
        this.idle = [];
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

    add(fn) {
        return new Promise((resolve, reject) => {
            this.waiting.push(() => {
                this.pending++;
                Promise.resolve()
                    .then(fn)
                    .then(resolve, reject)
                    .finally(() => {
                        this.pending--;
                        this.next();
                    });
            });
            // Started on a later tick, as the real queue does.
            Promise.resolve().then(() => this.next());
        });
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

    clear() {
        this.waiting = [];
    }
}

module.exports = PQueue;
module.exports.default = PQueue;
