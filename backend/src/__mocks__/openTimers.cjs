/**
 * The timers a test file leaves running: a worker told to end exits only once its event loop is empty, and one held
 * past 500 ms is killed with "failed to exit gracefully". `trackTimers(global)` wraps the file's setTimeout and
 * setInterval. `pending()` lists each still holding: an interval, or a timeout with 500 ms or more left.
 * `unseen()` waits up to 500 ms for ref'd timers the wrapper never saw (timers/promises, a kept setTimeout) to end,
 * then lists what is left as ["1 Timeout"], or [] when clean.
 * `endLibraryTimers()` clears redis-parser's housekeeping interval, which ends itself only after its buffer shrinks.
 */
const { performance } = require('perf_hooks');

const HOLDS_WORKER_MS = 500;
const POLL_MS = 10;
const remaining = (v) => v.ms - (performance.now() - v.startedAt);
const refTimeouts = () => process.getActiveResourcesInfo().filter((type) => type === 'Timeout').length;
// A timer cleared by a clear the wrapper never saw (t.close(), a kept clearTimeout) is destroyed but still has its ref.
const holds = (t) => !t._destroyed && (typeof t.hasRef === 'function' ? t.hasRef() : true);

function trackTimers(g) {
    const live = new Map();
    const wrapClear = (name) => {
        const orig = g[name];
        const clear = (t) => {
            live.delete(t);
            return orig.call(g, t);
        };
        Object.defineProperty(clear, 'name', { value: name });
        g[name] = clear;
    };
    const track = (name, repeats) => {
        const orig = g[name];
        const wrapped = (fn, ms, ...rest) => {
            if (typeof fn !== 'function') return orig.call(g, fn, ms, ...rest);
            const where = (new Error().stack || '').split('\n').find((l) => /^\s+at /.test(l) && !l.includes('openTimers.cjs'));
            let t;
            const run = repeats
                ? fn
                : (...args) => {
                      live.delete(t);
                      return fn(...args);
                  };
            t = orig.call(g, run, ms, ...rest);
            const meta = { name, ms: Number(ms) || 0, startedAt: performance.now(), repeats, where: (where || '').trim().replace(/^at /, '') };
            live.set(t, meta);
            if (typeof t.refresh === 'function') {
                const refresh = t.refresh;
                // refresh() restarts the wait and sets a fired timeout going again; holds() leaves a cleared one out.
                const restart = function () {
                    const result = refresh.call(this);
                    meta.startedAt = performance.now();
                    live.set(t, meta);
                    return result;
                };
                Object.defineProperty(t, 'refresh', { value: restart, configurable: true, writable: true });
            }
            return t;
        };
        // promisify(setTimeout) and the like read symbol-keyed properties of the original.
        for (const key of Object.getOwnPropertySymbols(orig)) wrapped[key] = orig[key];
        Object.defineProperty(wrapped, 'name', { value: name });
        g[name] = wrapped;
    };
    const before = refTimeouts();
    track('setTimeout', false);
    track('setInterval', true);
    wrapClear('clearTimeout');
    wrapClear('clearInterval');

    // The runtime counts ref'd timers but not their time left, so each one the wrapper lists is taken off the count.
    const unwatched = () => refTimeouts() - before - [...live.keys()].filter(holds).length;

    return {
        async unseen() {
            const deadline = Date.now() + HOLDS_WORKER_MS;
            while (unwatched() > 0 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, POLL_MS));
            }
            const n = unwatched();
            return n > 0 ? [`${n} Timeout`] : [];
        },
        endLibraryTimers() {
            for (const [t, v] of live) {
                if (v.where.includes('/node_modules/redis-parser/')) {
                    g.clearInterval(t);
                    live.delete(t);
                }
            }
        },
        pending() {
            return [...live.entries()]
                .filter(([t, v]) => holds(t) && (v.repeats || remaining(v) >= HOLDS_WORKER_MS))
                .map(([, v]) => `${v.name}(${v.ms} ms) at ${v.where}`);
        },
    };
}

module.exports = { trackTimers, HOLDS_WORKER_MS, POLL_MS };
