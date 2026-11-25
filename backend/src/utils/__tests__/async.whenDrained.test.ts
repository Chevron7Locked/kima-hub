/**
 * whenDrained waits for a set of tracked promises to empty, including ones added while it waits, and gives up after the
 * timeout when one is given.
 */

import { whenDrained } from "../async";

function tracked(set: Set<Promise<void>>, run: Promise<void>) {
  set.add(run);
  void run.catch(() => undefined).finally(() => set.delete(run));
}

describe("whenDrained", () => {
  it("resolves at once for an empty set", async () => {
    await expect(whenDrained(new Set())).resolves.toBeUndefined();
  });

  it("waits for work in the set, a failed one included", async () => {
    const set = new Set<Promise<void>>();
    let done = false;
    tracked(set, new Promise((r) => setTimeout(r, 10)).then(() => { done = true; }));
    tracked(set, Promise.reject(new Error("failed")));

    await whenDrained(set);

    expect(done).toBe(true);
    expect(set.size).toBe(0);
  });

  it("also waits for work added while it waits", async () => {
    const set = new Set<Promise<void>>();
    let second = false;
    tracked(set, new Promise<void>((r) => setTimeout(r, 10)).then(() => {
      tracked(set, new Promise<void>((r) => setTimeout(r, 10)).then(() => { second = true; }));
    }));

    await whenDrained(set);

    expect(second).toBe(true);
  });

  it("gives up after the timeout when work never ends", async () => {
    const set = new Set<Promise<void>>();
    tracked(set, new Promise<void>(() => {}));

    const started = Date.now();
    await whenDrained(set, 30);

    expect(Date.now() - started).toBeLessThan(1000);
    expect(set.size).toBe(1);
  });

  it("stops watching the set once it has given up", async () => {
    const set = new Set<Promise<void>>();
    tracked(set, new Promise<void>((r) => setTimeout(r, 60)));
    const watching = jest.spyOn(Promise, "allSettled");
    try {
      await whenDrained(set, 20);
      tracked(set, new Promise<void>(() => {}));
      await new Promise((r) => setTimeout(r, 100));

      expect(watching).toHaveBeenCalledTimes(1);
    } finally {
      watching.mockRestore();
    }
  });
});
