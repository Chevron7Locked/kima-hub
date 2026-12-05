/**
 * A generation that failed in a way trying again cannot mend is not tried again: BullMQ's later tries would fail the
 * same way and only hold the person's notice back. Real database; the generator is watched, not run.
 */
import { UnrecoverableError, type Job } from "bullmq";
import { Prisma } from "@prisma/client";
import { prisma } from "../../../utils/db";
import { discoverWeeklyService } from "../../../services/discoverWeekly";
import { processDiscoverWeekly } from "../discoverProcessor";
import type { WeeklyJobData } from "../../../services/discovery/weeklyJob";
import { IntegrationError } from "../../../utils/errors";

const ADMIN = "u_disc_retry_admin";
const job = { id: "t-retry", data: { userId: ADMIN }, updateProgress: jest.fn() } as unknown as Job<WeeklyJobData>;

let generate: jest.SpyInstance;
const failWith = (error: Error) => generate.mockRejectedValue(error);
const outcome = () => processDiscoverWeekly(job).then(() => undefined, (error: unknown) => error as Error);

beforeAll(async () => {
    await prisma.user.createMany({
        data: [{ id: ADMIN, username: ADMIN, passwordHash: "x", role: "admin", tokenVersion: 0 }],
        skipDuplicates: true,
    });
});
beforeEach(() => {
    generate = jest.spyOn(discoverWeeklyService, "generatePlaylist");
});
afterEach(() => generate.mockRestore());
afterAll(() => prisma.user.deleteMany({ where: { id: ADMIN } }));

it.each([
    ["a query Prisma refused to build", new Prisma.PrismaClientValidationError("bad", { clientVersion: "5" })],
    ["a table the database does not have", new Prisma.PrismaClientKnownRequestError("no table", {
        code: "P2021", clientVersion: "5",
    })],
    ["a column the database does not have", new Prisma.PrismaClientKnownRequestError("no column", {
        code: "P2022", clientVersion: "5",
    })],
    ["a query engine that crashed", new Prisma.PrismaClientRustPanicError("panicked", "5")],
])("fails for good, with the reason the person is told, on %s", async (_case, error) => {
    failWith(error);
    const failure = await outcome();
    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect(failure?.message).toBe("Something went wrong on the server; the log has the details");
});

it.each([
    ["sources that did not answer", new IntegrationError("Sources down", "discover", true)],
    ["a database that could not be reached", new Prisma.PrismaClientInitializationError("down", "5")],
    ["a row another try wrote first", new Prisma.PrismaClientKnownRequestError("taken", {
        code: "P2002", clientVersion: "5",
    })],
    ["an error nothing classifies", new Error("boom")],
])("leaves %s to BullMQ's next try, as thrown", async (_case, error) => {
    failWith(error);
    expect(await outcome()).toBe(error);
});
