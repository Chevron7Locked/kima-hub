/**
 * A progress save counts as done only once the server took it. Tested through `createProgressSaves().run`: the
 * server's answer to each send is the test's to give, and the playing item's position and end are the test's to set.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createProgressSaves, isNotFound, type ProgressSaves } from "@/lib/progress-saves";

type Outcome = "fail" | "ok" | "gone" | "refused" | "timeout" | "limited" | "expired";

const status = (code: number) => Object.assign(new Error(`status ${code}`), { status: code });
const errors: Record<Exclude<Outcome, "ok">, number> = {
    fail: 500,
    gone: 404,
    refused: 400,
    timeout: 408,
    limited: 429,
    expired: 401,
};

const server = {
    /** Each entry answers one send, in order; once used up, sends succeed. */
    outcomes: [] as Outcome[],
    sends: [] as Array<{ id: string; time: number; finished: boolean }>,
    /** Holds every send until it is let go (null: answered at once). */
    gate: null as Promise<void> | null,
};
const taken: string[] = [];
const failures: unknown[] = [];

let saves: ProgressSaves;
beforeEach(() => {
    saves = createProgressSaves();
    server.outcomes = [];
    server.sends = [];
    server.gate = null;
    taken.length = 0;
    failures.length = 0;
});

const hold = () => {
    let release!: () => void;
    server.gate = new Promise<void>((resolve) => (release = resolve));
    return () => {
        server.gate = null;
        release();
    };
};
const settle = () => new Promise((r) => setTimeout(r, 0));

interface Where {
    time?: number;
    asked?: boolean;
    atEnd?: boolean;
}
/** One save of item `id`, shaped as the audiobook caller makes it (a book's position zero is sent) unless asked. */
const save = (id: string, where: Where = {}, skipAtZero = false) => {
    const time = where.time ?? 0;
    return saves.run({
        id,
        asked: where.asked ?? false,
        atEnd: where.atEnd ?? false,
        position: time,
        skipAtZero,
        send: async (finishing) => {
            server.sends.push({ id, time: finishing ? 600 : time, finished: finishing });
            if (server.gate) await server.gate;
            const outcome = server.outcomes.shift() ?? "ok";
            if (outcome !== "ok") throw status(errors[outcome]);
            return { ok: true };
        },
        saved: (_answer, finishing) => {
            taken.push(`${id}:${finishing ? "finished" : "normal"}`);
        },
        failed: (err) => {
            failures.push(err);
        },
    });
};
const ends = (id: string) => save(id, { asked: true, atEnd: true });
const finishedFor = (id: string) => server.sends.filter((s) => s.id === id && s.finished).length;
const targets = () => server.sends.map((s) => s.id);

describe("saving a position", () => {
    it("tries a position again after its save failed", async () => {
        server.outcomes = ["fail"];
        await save("book", { time: 100 });
        await save("book", { time: 100 });
        expect(server.sends.map((s) => s.time)).toEqual([100, 100]);
        expect(failures).toHaveLength(1);
    });

    it("sends a position only once after its save worked", async () => {
        await save("book", { time: 100 });
        await save("book", { time: 100 });
        expect(server.sends).toHaveLength(1);
    });

    it("saves another item's first position even when it equals the last one saved", async () => {
        await save("book", { time: 100 });
        await save("other", { time: 100 });
        expect(targets()).toEqual(["book", "other"]);
    });

    it("tries again after two overlapping saves of one position both failed", async () => {
        const release = hold();
        server.outcomes = ["fail", "fail"];
        const first = save("book", { time: 100 });
        const second = save("book", { time: 200 });
        release();
        await Promise.all([first, second]);
        await save("book", { time: 100 });
        expect(server.sends.at(-1)).toEqual({ id: "book", time: 100, finished: false });
        expect(server.sends).toHaveLength(3);
    });

    it("skips an unfinished save at zero when the flow says so, and sends a finished one", async () => {
        await save("episode", { time: 0 }, true);
        await save("episode", { time: 0 }, true);
        expect(server.sends).toHaveLength(0);
        await save("episode", { time: 0, asked: true }, true);
        expect(server.sends).toEqual([{ id: "episode", time: 600, finished: true }]);
    });

    it("sends a position at zero for a flow that does not skip it", async () => {
        await save("book", { time: 0 });
        expect(server.sends).toEqual([{ id: "book", time: 0, finished: false }]);
    });

    it("does not send a podcast position again once it was saved", async () => {
        await save("episode", { time: 50 }, true);
        await save("episode", { time: 50 }, true);
        expect(server.sends).toHaveLength(1);
    });

    it("sends a podcast position again after its save failed", async () => {
        server.outcomes = ["fail"];
        await save("episode", { time: 50 }, true);
        await save("episode", { time: 50 }, true);
        expect(server.sends.map((s) => s.time)).toEqual([50, 50]);
    });

    it("sends a podcast position that moved, and a finished save at the same position", async () => {
        await save("episode", { time: 50 }, true);
        await save("episode", { time: 60 }, true);
        await save("episode", { time: 60, asked: true }, true);
        expect(server.sends.map((s) => s.time)).toEqual([50, 60, 600]);
    });

    it("hands each failure to the flow and never throws", async () => {
        server.outcomes = ["gone"];
        await expect(save("book", { time: 1 })).resolves.toBeUndefined();
        expect(isNotFound(failures[0])).toBe(true);
    });
});

describe("saving a finished item", () => {
    it("sends a failed finished save as finished again while the item is still at its end", async () => {
        server.outcomes = ["fail"];
        await ends("book");
        await save("book", { time: 600, atEnd: true });
        await save("book", { time: 600, atEnd: true });
        expect(server.sends).toEqual([
            { id: "book", time: 600, finished: true },
            { id: "book", time: 600, finished: true },
        ]);
    });

    it("does not send a finished save again when the server refused it, and tells the flow once", async () => {
        server.outcomes = ["refused"];
        await ends("book");
        await save("book", { time: 600, atEnd: true });
        await save("book", { time: 600, atEnd: true });
        expect(finishedFor("book")).toBe(1);
        expect(failures).toHaveLength(1);
    });

    it("lets an item scrubbed back from its end be saved at the new position after a failed finished save", async () => {
        server.outcomes = ["fail"];
        await ends("book");
        await save("book", { time: 300 });
        expect(server.sends).toEqual([
            { id: "book", time: 600, finished: true },
            { id: "book", time: 300, finished: false },
        ]);
    });

    it("keeps a normal save from overtaking a finished save that is still out", async () => {
        const release = hold();
        const finished = ends("book");
        await save("book", { time: 600, atEnd: true });
        expect(server.sends).toHaveLength(1);
        release();
        await finished;
    });

    it("keeps a finished save that worked from being undone by a normal save", async () => {
        await ends("book");
        await save("book", { time: 600, atEnd: true });
        expect(server.sends).toHaveLength(1);
    });

    it("keeps a finished save that worked from being undone when an overlapping finished save failed", async () => {
        const release = hold();
        server.outcomes = ["fail", "ok"];
        const first = ends("book");
        const second = ends("book");
        release();
        await Promise.all([first, second]);
        await save("book", { time: 600, atEnd: true });
        expect(server.sends).toHaveLength(2);
    });

    it("does not keep a finished save that failed after a newer save of the same item worked", async () => {
        const release = hold();
        server.outcomes = ["ok", "fail"];
        const finished = ends("book");
        server.gate = null;
        await save("book", { time: 300 });
        release();
        await finished;
        await save("other", { time: 50 });
        expect(finishedFor("book")).toBe(1);
    });

    it("hands a finished save's answer to the flow when it is taken", async () => {
        await ends("book");
        expect(taken).toEqual(["book:finished"]);
    });
});

describe("a finished save left behind by the item that moved on", () => {
    /** The first item ends and its finished save is out; another item plays before the save fails. */
    const stranded = async () => {
        const release = hold();
        server.outcomes = ["fail"];
        const finished = ends("book");
        const moved = save("other", { time: 1 });
        release();
        await Promise.all([finished, moved]);
        server.sends = [];
        taken.length = 0;
    };

    it("is sent again with the next save, and only for the first item", async () => {
        await stranded();
        await save("other", { time: 50 });
        await settle();
        await save("other", { time: 60 });
        expect(targets()).toEqual(["book", "other", "other"]);
        expect(server.sends[0].finished).toBe(true);
        expect(taken).toContain("book:finished");
    });

    it("keeps being sent after a request timeout or a rate limit", async () => {
        await stranded();
        server.outcomes = ["timeout", "ok", "limited", "ok", "ok", "ok"];
        for (const time of [50, 60, 70]) {
            await save("other", { time });
            await settle();
        }
        expect(finishedFor("book")).toBe(3);
    });

    it("keeps being sent after the session expired, until it is taken", async () => {
        await stranded();
        server.outcomes = ["expired", "ok", "ok", "ok"];
        for (const time of [50, 60, 70]) {
            await save("other", { time });
            await settle();
        }
        expect(finishedFor("book")).toBe(2);
    });

    it("stops being sent once the server refuses it", async () => {
        await stranded();
        server.outcomes = ["refused", "ok", "ok", "ok"];
        for (const time of [50, 60, 70]) {
            await save("other", { time });
            await settle();
        }
        expect(finishedFor("book")).toBe(1);
    });

    it("hands a refused resend to the flow's failure once, as a refused first send would be", async () => {
        await stranded();
        failures.length = 0;
        server.outcomes = ["refused", "ok", "ok"];
        for (const time of [50, 60, 70]) {
            await save("other", { time });
            await settle();
        }
        expect(failures).toHaveLength(1);
        expect((failures[0] as { status: number }).status).toBe(400);
    });

    it("hands the flow an item gone on a resend as not found", async () => {
        await stranded();
        failures.length = 0;
        server.outcomes = ["gone", "ok", "ok"];
        await save("other", { time: 50 });
        await settle();
        expect(failures).toHaveLength(1);
        expect(isNotFound(failures[0])).toBe(true);
    });

    it("does not hand the flow a resend that will be tried again", async () => {
        await stranded();
        failures.length = 0;
        server.outcomes = ["timeout", "ok", "limited", "ok", "expired", "ok", "ok", "ok"];
        for (const time of [50, 60, 70, 80]) {
            await save("other", { time });
            await settle();
        }
        expect(failures).toHaveLength(0);
    });

    it("stops being sent once the item is gone", async () => {
        await stranded();
        server.outcomes = ["gone", "ok", "ok", "ok"];
        for (const time of [50, 60, 70]) {
            await save("other", { time });
            await settle();
        }
        expect(finishedFor("book")).toBe(1);
    });

    it("is kept when another item's finished save fails too", async () => {
        await stranded();
        server.outcomes = ["fail", "fail"];
        await ends("other");
        server.sends = [];
        await save("third", { time: 50 });
        expect(targets()).toEqual(["book", "other", "third"]);
    });

    it("is dropped once a newer save of that item has worked", async () => {
        await stranded();
        server.outcomes = ["fail"];
        await save("other", { time: 5 });
        await settle();
        await save("book", { time: 100 });
        server.sends = [];
        await save("other", { time: 70 });
        await settle();
        expect(finishedFor("book")).toBe(0);
    });

    it("holds a normal save of the item at its end while it is being sent again", async () => {
        await stranded();
        const release = hold();
        const resending = save("other", { time: 50 });
        const before = server.sends.length;
        await save("book", { time: 600, atEnd: true });
        expect(server.sends).toHaveLength(before);
        release();
        await resending;
        await settle();
    });

    it("leaves another item's saves going when the first item's save is answered not found", async () => {
        const release = hold();
        server.outcomes = ["gone"];
        const first = save("book", { time: 100 });
        const second = save("other", { time: 100 });
        release();
        await Promise.all([first, second]);
        server.sends = [];
        await save("other", { time: 150 });
        expect(server.sends).toEqual([{ id: "other", time: 150, finished: false }]);
    });
});
