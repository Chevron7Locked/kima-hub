/**
 * Lidarr's health: a failed status call or a fresh database error in its log
 * pauses Lidarr with backoff and alerts admins once; recovery undoes both and
 * resumes held downloads. A refused API key is no outage: it pauses nothing,
 * releases an earlier pause, and alerts admins once until the key works.
 */

const lidarr = { get: jest.fn() };
jest.mock("../lidarrClient", () => ({
    ...jest.requireActual("../lidarrClient"),
    createLidarrClient: () => lidarr,
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn().mockResolvedValue({ lidarrEnabled: true, lidarrUrl: "http://lidarr", lidarrApiKey: "key", unreadableFields: [] }),
}));
jest.mock("../sourcePauseController", () => ({
    sourcePauseController: { pause: jest.fn(), release: jest.fn() },
}));
jest.mock("../notificationService", () => ({
    notificationService: { notifyAdmins: jest.fn(), resolve: jest.fn() },
}));
jest.mock("../simpleDownloadManager", () => ({
    simpleDownloadManager: { resumeHeldDownloads: jest.fn().mockResolvedValue(0) },
}));

import type * as Health from "../lidarrHealth";

const LIDARR_UNHEALTHY = "LIDARR_UNHEALTHY";
let lidarrHealthMonitor: typeof Health.lidarrHealthMonitor;
let sourcePauseController: { pause: jest.Mock; release: jest.Mock };
let notificationService: { notifyAdmins: jest.Mock; resolve: jest.Mock };
let simpleDownloadManager: { resumeHeldDownloads: jest.Mock };

const minutes = (n: number) => n * 60_000;
const logs = (...records: Array<{ minutesAgo: number; message: string }>) => ({
    data: {
        records: records.map((r) => ({ time: new Date(Date.now() - minutes(r.minutesAgo)).toISOString(), message: r.message })),
    },
});
const healthy = (log = logs()) =>
    lidarr.get.mockImplementation(async (path: string) => (path === "/api/v1/log" ? log : { data: {} }));
const down = () => lidarr.get.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { isAxiosError: true }));

// A fresh monitor per test: its backoff deliberately survives brief recoveries.
beforeEach(async () => {
    jest.resetModules();
    ({ lidarrHealthMonitor } = require("../lidarrHealth"));
    ({ sourcePauseController } = require("../sourcePauseController"));
    ({ notificationService } = require("../notificationService"));
    ({ simpleDownloadManager } = require("../simpleDownloadManager"));
    healthy();
    await lidarrHealthMonitor.check();
    jest.clearAllMocks();
});

it("pauses Lidarr with backoff and alerts admins once while it is down", async () => {
    down();
    const delays = [];
    for (let i = 0; i < 5; i++) delays.push(await lidarrHealthMonitor.check());

    expect(delays).toEqual([1, 2, 5, 15, 15].map(minutes));
    expect(sourcePauseController.pause).toHaveBeenCalledTimes(5);
    expect(sourcePauseController.pause).toHaveBeenLastCalledWith("lidarr", expect.objectContaining({ code: LIDARR_UNHEALTHY }));
    expect(notificationService.notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notificationService.notifyAdmins).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Lidarr is unhealthy", groupKey: "lidarr-health" })
    );
    expect(lidarrHealthMonitor.getState()).toMatchObject({ status: "unhealthy", reason: "Lidarr did not answer: connect ECONNREFUSED" });
    expect(simpleDownloadManager.resumeHeldDownloads).not.toHaveBeenCalled();
});

it("pauses with a reason free of the error's raw text, which holds the host and port", async () => {
    lidarr.get.mockRejectedValue(
        Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:8686"), { isAxiosError: true, code: "ECONNREFUSED" })
    );
    await lidarrHealthMonitor.check();

    expect(sourcePauseController.pause).toHaveBeenLastCalledWith(
        "lidarr",
        expect.objectContaining({ message: "Lidarr did not answer (could not be reached)" })
    );
    expect(lidarrHealthMonitor.getState()).toMatchObject({ reason: "Lidarr did not answer: connect ECONNREFUSED 10.0.0.5:8686" });
});

const refusedKey = () => {
    const { AxiosError } = require("axios");
    const { NOT_LIDARR } = require("../lidarrClient");
    const error = new AxiosError("The address answered 401: check the Lidarr API key", NOT_LIDARR);
    error.keyRefused = true;
    lidarr.get.mockRejectedValue(error);
};

describe("an address that refuses the API key", () => {
    it("pauses nothing, alerts admins once, and is no outage", async () => {
        refusedKey();
        const delays = [];
        for (let i = 0; i < 3; i++) delays.push(await lidarrHealthMonitor.check());

        expect(delays).toEqual([60_000, 60_000, 60_000]);
        expect(sourcePauseController.pause).not.toHaveBeenCalled();
        expect(notificationService.notifyAdmins).toHaveBeenCalledTimes(1);
        expect(notificationService.notifyAdmins).toHaveBeenCalledWith(
            expect.objectContaining({ type: "error", title: "Lidarr refused the API key", groupKey: "lidarr-health" })
        );
        expect(lidarrHealthMonitor.getState()).toMatchObject({ status: "keyRefused", reason: "Lidarr refused the API key" });
    });

    it("frees a pause an earlier outage left, and starts the jobs it held", async () => {
        down();
        await lidarrHealthMonitor.check();
        sourcePauseController.release.mockClear();
        refusedKey();
        await lidarrHealthMonitor.check();

        expect(sourcePauseController.release).toHaveBeenCalledWith("lidarr", LIDARR_UNHEALTHY);
        expect(simpleDownloadManager.resumeHeldDownloads).toHaveBeenCalled();
        expect(lidarrHealthMonitor.getState().status).toBe("keyRefused");
    });

    it("clears its alert once the key works", async () => {
        refusedKey();
        await lidarrHealthMonitor.check();
        healthy();
        await lidarrHealthMonitor.check();

        expect(notificationService.resolve).toHaveBeenCalledWith("lidarr-health");
        expect(lidarrHealthMonitor.getState().status).toBe("ok");
    });

    it("leaves a wrong address (not Lidarr) an outage that pauses", async () => {
        const { AxiosError } = require("axios");
        const { NOT_LIDARR } = require("../lidarrClient");
        lidarr.get.mockRejectedValue(new AxiosError("The address answered 200, but not as Lidarr", NOT_LIDARR));
        await lidarrHealthMonitor.check();

        expect(sourcePauseController.pause).toHaveBeenCalledTimes(1);
        expect(lidarrHealthMonitor.getState().status).toBe("unhealthy");
    });
});

it("recovers: lifts the pause, clears the alert, resumes held downloads", async () => {
    down();
    await lidarrHealthMonitor.check();
    healthy();

    expect(await lidarrHealthMonitor.check()).toBe(minutes(1));
    expect(sourcePauseController.release).toHaveBeenCalledWith("lidarr", LIDARR_UNHEALTHY);
    expect(notificationService.resolve).toHaveBeenCalledWith("lidarr-health");
    expect(simpleDownloadManager.resumeHeldDownloads).toHaveBeenCalled();
    expect(lidarrHealthMonitor.getState().status).toBe("ok");
});

it("keeps the backoff across a brief recovery", async () => {
    down();
    await lidarrHealthMonitor.check();
    healthy();
    await lidarrHealthMonitor.check();
    down();

    expect(await lidarrHealthMonitor.check()).toBe(minutes(2));
});

it("counts a new database error in Lidarr's log, once", async () => {
    healthy(logs({ minutesAgo: 0, message: "database disk image is malformed" }));
    await lidarrHealthMonitor.check();
    expect(lidarrHealthMonitor.getState()).toMatchObject({
        status: "unhealthy",
        reason: "Lidarr's database is failing: database disk image is malformed",
    });

    await lidarrHealthMonitor.check();
    expect(lidarrHealthMonitor.getState().status).toBe("ok");
});

it("ignores old and unrelated log errors", async () => {
    healthy(logs({ minutesAgo: 60, message: "database is locked" }, { minutesAgo: 0, message: "Indexer search failed" }));

    await lidarrHealthMonitor.check();
    expect(lidarrHealthMonitor.getState().status).toBe("ok");
    expect(sourcePauseController.pause).not.toHaveBeenCalled();
});

it("checks at once when a request elsewhere finds Lidarr down, and stops listening when stopped", async () => {
    const { lidarrService } = require("../lidarr");
    const listen = jest.spyOn(lidarrService, "onOutage");
    lidarrHealthMonitor.start();
    const outage: () => void = listen.mock.calls[0][0] as () => void;
    const scheduled = jest.spyOn(global, "setTimeout");

    outage();
    expect(scheduled).toHaveBeenCalledWith(expect.any(Function), 0);

    lidarrHealthMonitor.stop();
    scheduled.mockClear();
    outage();
    expect(scheduled).not.toHaveBeenCalled();
    scheduled.mockRestore();
});
