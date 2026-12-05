import { updateBatchStatus } from "../optimisticBatchUpdate";
import { prisma } from "../../../utils/db";
import { logger } from "../../../utils/logger";

const P = "zz-optimisticBatchUpdate-";
const USER = `${P}user`;
const BATCH = `${P}batch`;

async function wipe() {
    await prisma.user.deleteMany({ where: { id: USER } }); // its batches go too
}

/** A batch seeded in `status` with `errorMessage` and `version` as given. */
const seedBatch = (status: string, errorMessage: string | null = null, version = 3) =>
    prisma.discoveryBatch.create({
        data: {
            id: BATCH, userId: USER, weekStart: new Date("2026-11-30T00:00:00Z"),
            targetSongCount: 10, status, errorMessage, version,
        },
    });

const storedBatch = () => prisma.discoveryBatch.findUnique({ where: { id: BATCH } });

describe("updateBatchStatus", () => {
    beforeEach(async () => {
        jest.restoreAllMocks();
        await wipe();
        await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x" } });
    });

    afterAll(wipe);

    it("stops at once when the batch has left the expected status, and says which status it found", async () => {
        await seedBatch("failed", "Cancelled by user");
        const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});

        const result = await updateBatchStatus(BATCH, {
            status: "scanning",
            expectedStatus: "scanning",
            scanStartedAt: new Date(),
        });

        expect(result.success).toBe(false);
        expect(result.retries).toBe(0);
        expect(result.error).toContain("failed");
        expect(result.error).toContain("scanning");
        expect(warn).not.toHaveBeenCalled();

        // The row is exactly as it was: the refused write changed nothing.
        const row = await storedBatch();
        expect(row!.status).toBe("failed");
        expect(row!.errorMessage).toBe("Cancelled by user");
        expect(row!.version).toBe(3);
    });

    it("retries and applies when another writer bumped the version but kept the expected status", async () => {
        await seedBatch("scanning");
        const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
        const update = jest.spyOn(prisma.discoveryBatch, "update");
        // Another writer wins the first round: it bumps the version and keeps the batch scanning.
        update.mockImplementationOnce((() => (async () => {
            await prisma.discoveryBatch.updateMany({ where: { id: BATCH }, data: { version: 4 } });
            throw { code: "P2025" };
        })()) as never);

        const result = await updateBatchStatus(BATCH, {
            status: "completed",
            expectedStatus: "scanning",
            finalSongCount: 7,
        });

        expect(result.success).toBe(true);
        expect(result.retries).toBe(1);
        expect(warn).not.toHaveBeenCalled();
        const row = await storedBatch();
        expect(row!.status).toBe("completed");
        expect(row!.finalSongCount).toBe(7);
        expect(row!.version).toBe(5); // 3 -> rival's 4 -> our applied write
    });

    it("gives up after exactly the max retries, counting them truthfully", async () => {
        await seedBatch("downloading");
        const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
        const update = jest.spyOn(prisma.discoveryBatch, "update");
        update.mockImplementation(((() => (async () => {
            throw { code: "P2025" };
        })()) as never));

        const result = await updateBatchStatus(BATCH, { status: "completed" }, {
            maxRetries: 2, retryDelayMs: 1,
        });

        expect(result.success).toBe(false);
        expect(result.retries).toBe(2); // 2 retries, not 3
        expect(update).toHaveBeenCalledTimes(3); // the write plus 2 retries, not 4
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it("retries inside a transaction without sleeping, so the open transaction is not held for the backoff", async () => {
        await seedBatch("scanning");
        jest.spyOn(Math, "random").mockReturnValue(1); // make any sleep the full retryDelayMs

        const startedAt = Date.now();
        await prisma.$transaction(async (tx) => {
            // A tx client whose first update loses to another writer bumping the version, keeping scanning.
            let raced = false;
            const racingTx = {
                discoveryBatch: {
                    findUnique: (args: never) => tx.discoveryBatch.findUnique(args),
                    update: ((args: never) =>
                        (raced
                            ? tx.discoveryBatch.update(args)
                            : (async () => {
                                  raced = true;
                                  await prisma.discoveryBatch.updateMany({
                                      where: { id: BATCH },
                                      data: { version: 4 },
                                  });
                                  throw { code: "P2025" };
                              })())) as never,
                },
            } as never;

            const result = await updateBatchStatus(
                BATCH,
                { status: "completed", finalSongCount: 7 },
                { retryDelayMs: 1500 }, // a sleeping retry would take at least this long
                racingTx
            );
            expect(result.success).toBe(true);
            expect(result.retries).toBe(1);
        });

        expect(Date.now() - startedAt).toBeLessThan(1500); // raced straight through, no backoff in-tx
        const row = await storedBatch();
        expect(row!.status).toBe("completed");
        expect(row!.version).toBe(5);
    });
});
