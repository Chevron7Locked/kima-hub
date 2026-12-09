import { UnrecoverableError, type Job } from "bullmq";
import { failedForGood } from "../failedForGood";

const job = (attemptsMade: number, attempts?: number) => ({ attemptsMade, opts: { attempts } }) as Pick<Job, "attemptsMade" | "opts">;

it("is false while tries are left", () => {
    expect(failedForGood(job(1, 3), new Error("x"))).toBe(false);
    expect(failedForGood(job(2, 3), new Error("x"))).toBe(false);
});

it("is true once the last try has failed", () => {
    expect(failedForGood(job(3, 3), new Error("x"))).toBe(true);
});

it("counts a job with no attempts set as one try", () => {
    expect(failedForGood(job(0), new Error("x"))).toBe(false);
    expect(failedForGood(job(1), new Error("x"))).toBe(true);
});

it("is true for an unrecoverable error, or a subclass of it, with tries left", () => {
    expect(failedForGood(job(0, 3), new UnrecoverableError("stalled"))).toBe(true);
    class Refused extends UnrecoverableError {}
    expect(failedForGood(job(1, 3), new Refused("no"))).toBe(true);
});

it("does not take an error that merely carries the name for an unrecoverable one", () => {
    expect(failedForGood(job(1, 3), Object.assign(new Error("x"), { name: "UnrecoverableError" }))).toBe(false);
});
