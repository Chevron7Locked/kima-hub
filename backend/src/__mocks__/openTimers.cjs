/**
 * The timers a test file leaves running: a worker told to end exits only once its event loop is empty, and one held
 * past 500 ms is killed with "failed to exit gracefully". `trackTimers(global)` wraps the file's setTimeout and
 * setInterval. `pending()` lists each still holding: an interval, or a timeout with 500 ms or more left.
 * `endLibraryTimers()` clears redis-parser's housekeeping interval, which ends itself only after its buffer shrinks.
 */
const { performance } = require('perf_hooks');

const HOLDS_WORKER_MS = 500;
const remaining = (v) => v.ms - (performance.now() - v.startedAt);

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
            const where = (new Error().stack || '').split('\n').find((l) => /^\s+at /.test(l) && !l.includes('openTimers.cjs'));
            let t;
            const run = repeats
                ? fn
                : (...args) => {
                      live.delete(t);
                      return fn(...args);
                  };
            t = orig.call(g, run, ms, ...rest);
            live.set(t, { name, ms: Number(ms) || 0, startedAt: performance.now(), repeats, where: (where || '').trim().replace(/^at /, '') });
            return t;
        };
        // promisify(setTimeout) and the like read symbol-keyed properties of the original.
        for (const key of Object.getOwnPropertySymbols(orig)) wrapped[key] = orig[key];
        Object.defineProperty(wrapped, 'name', { value: name });
        g[name] = wrapped;
    };
    track('setTimeout', false);
    track('setInterval', true);
    wrapClear('clearTimeout');
    wrapClear('clearInterval');

    return {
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
                .filter(([t, v]) => (typeof t.hasRef === 'function' ? t.hasRef() : true) && (v.repeats || remaining(v) >= HOLDS_WORKER_MS))
                .map(([, v]) => `${v.name}(${v.ms} ms) at ${v.where}`);
        },
    };
}

module.exports = { trackTimers, HOLDS_WORKER_MS };
