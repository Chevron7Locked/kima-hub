/**
 * The sockets, servers and lookups a test file leaves open: a worker told to end exits only once its event loop is
 * empty, and one held past 500 ms is killed with "failed to exit gracefully", naming no file. `trackHandles()` counts
 * what was open when the file's environment was made; `left()` waits up to 500 ms for what the file added to close
 * (the time openTimers.cjs gives a timer), and lists what did not ("2 TCPSocketWrap"). Timers are openTimers.cjs's;
 * the worker's own pipes are not counted.
 */
const { HOLDS_WORKER_MS } = require('./openTimers.cjs');

const HOLDS_WORKER = /^(TCP|UDP|TLS|GetAddrInfoReq|GetNameInfoReq)/;
const POLL_MS = 10;

function open() {
    const counts = {};
    for (const type of process.getActiveResourcesInfo()) {
        if (HOLDS_WORKER.test(type)) counts[type] = (counts[type] || 0) + 1;
    }
    return counts;
}

function trackHandles() {
    const before = open();
    const added = () =>
        Object.entries(open())
            .filter(([type, n]) => n > (before[type] || 0))
            .map(([type, n]) => `${n - (before[type] || 0)} ${type}`);
    return {
        async left() {
            const deadline = Date.now() + HOLDS_WORKER_MS;
            let still = added();
            while (still.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, POLL_MS));
                still = added();
            }
            return still;
        },
    };
}

module.exports = { trackHandles };
