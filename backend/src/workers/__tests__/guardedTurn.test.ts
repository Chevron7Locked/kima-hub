/**
 * A guarded turn starts its work only when the previous turn's work has settled, not just its timeout.
 */

import { guardedTurn } from "../guardedTurn";
import { TimeoutError } from "../../utils/timeout";
import { logger } from "../../utils/logger";

function deferred() {
    let resolve!: () => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const settle = () => new Promise((r) => setImmediate(r));

describe("guardedTurn", () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
        warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => {
        warn.mockRestore();
    });

    it("skips a turn while the previous work outlives its timeout, then runs once that work settles", async () => {
        const runs = [deferred(), deferred()];
        let started = 0;
        const turn = guardedTurn("sweep", () => runs[started++].promise, 10);

        await expect(turn()).rejects.toThrow("sweep timed out");
        await turn();

        expect(started).toBe(1);
        expect(warn).toHaveBeenCalledWith("sweep: the previous run is still working, so this turn is skipped");

        runs[0].resolve();
        await settle();
        const second = turn();
        runs[1].resolve();
        await second;

        expect(started).toBe(2);
    });

    it("runs again on the next turn after work that rejects", async () => {
        let started = 0;
        const turn = guardedTurn("sweep", async () => {
            started++;
            throw new Error("broke");
        }, 1000);

        await expect(turn()).rejects.toThrow("broke");
        await expect(turn()).rejects.toThrow("broke");

        expect(started).toBe(2);
        expect(warn).not.toHaveBeenCalled();
    });

    it("runs again on the next turn after work that rejects past its timeout", async () => {
        const first = deferred();
        let started = 0;
        const turn = guardedTurn("sweep", () => (started++ === 0 ? first.promise : Promise.resolve()), 10);

        await expect(turn()).rejects.toBeInstanceOf(TimeoutError);
        first.reject(new Error("broke late"));
        await settle();
        await turn();

        expect(started).toBe(2);
    });

    it("runs again on the next turn after work that throws before returning a promise", async () => {
        let started = 0;
        const turn = guardedTurn("sweep", () => {
            started++;
            throw new Error("threw at once");
        }, 1000);

        await expect(turn()).rejects.toThrow("threw at once");
        await expect(turn()).rejects.toThrow("threw at once");

        expect(started).toBe(2);
    });
});
