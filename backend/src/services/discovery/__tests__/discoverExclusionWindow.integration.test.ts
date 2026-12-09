/**
 * How long a past Discover pick stays out of new weeks is the listener's `exclusionMonths` alone: the exclusion the
 * build wrote (expiring that many months after the pick) decides, whatever the suggestion rows say. Real database;
 * no Lidarr set up.
 */
import { prisma } from "../../../utils/db";
import { discoverWeeklyService } from "../../discoverWeekly";
import { forgetOwnedIndex } from "../ownedIndexVersion";
import { useNoLidarr } from "../../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../../__tests__/helpers/engineConnections";

jest.setTimeout(60_000);

const P = "zz-exw_";
const USER = `${P}user`;
const RG = `${P}rg`;
const NAME = `${P}Cat Power`;
const TITLE = `${P}Moon Pix`;

const monthsFromNow = (n: number) => {
    const d = new Date();
    d.setMonth(d.getMonth() + n);
    return d;
};

/** What the build leaves for a pick made `agoMonths` ago under a setting of `setting` months. */
const exclusion = (agoMonths: number, setting: number) =>
    setting === 0
        ? Promise.resolve()
        : prisma.discoverExclusion.create({
              data: { userId: USER, albumMbid: RG, lastSuggestedAt: monthsFromNow(-agoMonths), expiresAt: monthsFromNow(setting - agoMonths) },
          });

/** The suggestion row of the same pick: it can outlive the exclusion or be gone already. */
const suggestion = (agoMonths: number, status: "ACTIVE" | "DELETED") =>
    prisma.discoveryAlbum.create({
        data: { userId: USER, rgMbid: RG, artistName: NAME, albumTitle: TITLE, weekStartDate: monthsFromNow(-agoMonths), status },
    });

const canReturn = async () =>
    (await (discoverWeeklyService as any).isValidUnownedAlbum(RG, USER, NAME, TITLE, null)).valid as boolean;

async function wipeRows() {
    await prisma.discoverExclusion.deleteMany({ where: { userId: USER } });
    await prisma.discoveryAlbum.deleteMany({ where: { userId: USER } });
    await prisma.unavailableAlbum.deleteMany({ where: { userId: USER } });
}

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await useNoLidarr();
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x" } });
});
beforeEach(async () => {
    await wipeRows();
    forgetOwnedIndex();
});
afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe("a past Discover pick", () => {
    it("can return at once under a setting of 0, even with its suggestion row still there", async () => {
        await exclusion(1, 0);
        await suggestion(1, "DELETED");

        expect(await canReturn()).toBe(true);
    });

    it("stays out under a setting of 3 when picked 2 months ago, with or without its suggestion row", async () => {
        await exclusion(2, 3);
        expect(await canReturn()).toBe(false);

        await suggestion(2, "DELETED");
        expect(await canReturn()).toBe(false);
    });

    it("can return under a setting of 3 when picked 4 months ago, even with its suggestion row still there", async () => {
        await exclusion(4, 3);
        await suggestion(4, "ACTIVE");

        expect(await canReturn()).toBe(true);
    });

    it("can return when its suggestion row is from this week but the exclusion has run out", async () => {
        await exclusion(4, 3);
        await suggestion(0, "ACTIVE");

        expect(await canReturn()).toBe(true);
    });
});
