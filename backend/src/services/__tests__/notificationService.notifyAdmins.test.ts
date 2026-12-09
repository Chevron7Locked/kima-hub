/**
 * `notifyAdmins` files the alert for every admin it can: one admin's failing row is logged and the rest still
 * get theirs.
 */

import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { notificationService } from "../notificationService";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const ADMINS = ["nsa_admin_a", "nsa_admin_b", "nsa_admin_c"];
const USER = "nsa_user";

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [...ADMINS, USER] } } });
    await prisma.user.createMany({
        data: [
            ...ADMINS.map((id) => ({ id, username: id, passwordHash: "x", role: "admin", tokenVersion: 0 })),
            { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 },
        ],
    });
});

afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.notification.deleteMany({ where: { groupKey: "nsa" } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [...ADMINS, USER] } } });
    await closeEngineConnections();
});

const alert = () => ({ type: "error" as const, title: "Alert", groupKey: "nsa" });
const rowOwners = async () =>
    (await prisma.notification.findMany({ where: { groupKey: "nsa" }, select: { userId: true } }))
        .map((r) => r.userId)
        .sort();

it("files a row for every admin and none for anyone else", async () => {
    await notificationService.notifyAdmins(alert());
    expect(await rowOwners()).toEqual(expect.arrayContaining(ADMINS));
    expect(await rowOwners()).not.toContain(USER);
});

it("logs an admin whose row fails and still files the rest", async () => {
    const create = notificationService.create.bind(notificationService);
    jest.spyOn(notificationService, "create").mockImplementation(async (p) => {
        if (p.userId === ADMINS[0]) throw new Error("row refused");
        return create(p);
    });
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});

    await expect(notificationService.notifyAdmins(alert())).resolves.toBeUndefined();

    const owners = await rowOwners();
    expect(owners).not.toContain(ADMINS[0]);
    expect(owners).toEqual(expect.arrayContaining([ADMINS[1], ADMINS[2]]));
    expect(logged).toHaveBeenCalledTimes(1);
});

it("skips the admin it is told to leave out, who has been told already, and files the rest", async () => {
    await notificationService.notifyAdmins(alert(), { except: ADMINS[0] });
    const owners = await rowOwners();
    expect(owners).not.toContain(ADMINS[0]);
    expect(owners).toEqual(expect.arrayContaining([ADMINS[1], ADMINS[2]]));
});

it("leaves out nobody when the one to skip is not an admin", async () => {
    await notificationService.notifyAdmins(alert(), { except: USER });
    expect(await rowOwners()).toEqual(expect.arrayContaining(ADMINS));
});
