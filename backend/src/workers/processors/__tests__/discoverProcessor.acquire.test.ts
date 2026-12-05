/**
 * Building Discover Weekly downloads albums, so the job follows the download rule whoever queued it: the button is
 * gated, but the Monday run queues every user who turned Discover on. Real database; the generator itself is
 * watched, not run, since it would reach the outside world.
 */
import { UnrecoverableError, type Job } from "bullmq";
import { prisma } from "../../../utils/db";
import { invalidateSystemSettingsCache } from "../../../utils/systemSettings";
import { discoverWeeklyService } from "../../../services/discoverWeekly";
import { processDiscoverWeekly } from "../discoverProcessor";
import type { WeeklyJobData } from "../../../services/discovery/weeklyJob";
import { eventBus } from "../../../services/eventBus";
import { ACQUIRE_REFUSED } from "../../../utils/acquirePermission";

const MEMBER = "u_disc_member";
const ADMIN = "u_disc_admin";

const job = (userId: string) => ({ id: `t-${userId}`, data: { userId }, updateProgress: jest.fn() }) as unknown as Job<WeeklyJobData>;

const setToggle = async (allowMemberAcquire: boolean) => {
    await prisma.systemSettings.upsert({ where: { id: "default" }, create: { id: "default", allowMemberAcquire }, update: { allowMemberAcquire } });
    invalidateSystemSettingsCache();
};

let generate: jest.SpyInstance;

beforeAll(async () => {
    await prisma.user.createMany({
        data: [
            { id: MEMBER, username: MEMBER, passwordHash: "x", role: "user", tokenVersion: 0 },
            { id: ADMIN, username: ADMIN, passwordHash: "x", role: "admin", tokenVersion: 0 },
        ],
        skipDuplicates: true,
    });
});

beforeEach(() => {
    generate = jest.spyOn(discoverWeeklyService, "generatePlaylist").mockResolvedValue({ success: true, cancelled: false, batchId: "b1", downloadsQueued: 3 });
});

afterEach(() => generate.mockRestore());

afterAll(async () => {
    await setToggle(false);
    await prisma.user.deleteMany({ where: { id: { in: [MEMBER, ADMIN] } } });
});

it("refuses a member while member downloads are off, for good and with the reason, without generating anything", async () => {
    await setToggle(false);
    const refusal = await processDiscoverWeekly(job(MEMBER)).catch((error: unknown) => error);
    // Final, so BullMQ does not try it again, and its text is what the person's notice says.
    expect(refusal).toBeInstanceOf(UnrecoverableError);
    expect((refusal as Error).message).toBe(ACQUIRE_REFUSED);
    expect(generate).not.toHaveBeenCalled();
});

it("builds a member's playlist once the operator allows member downloads, and an admin's always", async () => {
    await setToggle(true);
    await processDiscoverWeekly(job(MEMBER));
    await setToggle(false);
    await processDiscoverWeekly(job(ADMIN));
    expect(generate.mock.calls.map(([generation]) => generation.userId)).toEqual([MEMBER, ADMIN]);
});

it("reports the downloads queued and leaves the batch's progress to the batch check", async () => {
    const emit = jest.spyOn(eventBus, "emit");
    try {
        const result = await processDiscoverWeekly(job(ADMIN));
        expect(result).toEqual({ success: true, batchId: "b1", downloadsQueued: 3 });
        // A "downloading, 0 of 0" sent after generation would overwrite the batch check's real progress.
        expect(emit.mock.calls.filter(([e]) => e.type === "discover:progress")).toEqual([]);
    } finally {
        emit.mockRestore();
    }
});

it("carries on the week a member's generation made before member downloads went off, when BullMQ runs it again", async () => {
    const generationId = "gen-made-before-the-toggle";
    await setToggle(true);
    const week = await prisma.discoveryBatch.create({
        data: { userId: MEMBER, weekStart: new Date(), targetSongCount: 10, generationId },
    });
    try {
        await setToggle(false);
        const rerun = { ...job(MEMBER), data: { userId: MEMBER, generationId }, attemptsStarted: 2 } as unknown as Job<WeeklyJobData>;

        await processDiscoverWeekly(rerun);

        // The week stands whatever the settings say now, as a week made before Discover was turned off does.
        expect(generate).toHaveBeenCalledWith(expect.objectContaining({ userId: MEMBER, generationId }));
    } finally {
        await prisma.discoveryBatch.delete({ where: { id: week.id } });
    }
});
