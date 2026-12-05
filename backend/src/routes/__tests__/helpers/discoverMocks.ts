/**
 * Mock factories for the modules routes/discover.ts imports at load time but a route test does not exercise.
 * Use them as `jest.mock("<path>", () => require("./helpers/discoverMocks").<factory>())`.
 */

export const discoverQueuesMock = () => ({
    discoverQueue: {
        getJob: jest.fn(),
        add: jest.fn(),
        getActive: jest.fn().mockResolvedValue([]),
        getJobs: jest.fn().mockResolvedValue([]),
        // A finished job queued again has its stall count cleared on its hash.
        toKey: (type: string) => `bull:discover-weekly-v2:${type}`,
        getBackend: () => ({ client: Promise.resolve({ hdel: jest.fn().mockResolvedValue(1) }) }),
    },
    scanQueue: { add: jest.fn().mockResolvedValue(undefined) },
});

/** services/lidarr with its real types and labels (other modules read them at load time) and `service` in place of
 * `lidarrService`. */
export const lidarrMock = (service: object = {}) => ({
    ...jest.requireActual("../../../services/lidarr"),
    lidarrService: service,
});

export const emptyLidarrMock = () => lidarrMock();

/** A lock that runs the guarded body at once, with a signal that has not aborted. */
export const distributedLockMock = () => ({
    distributedLock: {
        withLock: jest.fn(async (_key: string, _ttl: number, fn: (signal: AbortSignal) => unknown) =>
            fn(new AbortController().signal),
        ),
    },
});
