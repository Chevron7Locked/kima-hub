/**
 * What the server does before it listens, on the real test database and Redis: the downloads the last process was
 * running are failed before the first request can be served. A sweep that throws is tried once more, then logged
 * without stopping start.
 */

import { prisma } from "../utils/db";
import * as downloadJobs from "../services/downloads/jobs";
import { startServer } from "../serverStart";
import { expectLog } from "./helpers/expectedLogs";
import { closeEngineConnections } from "./helpers/engineConnections";

jest.setTimeout(30_000);

const USER = "server_start_user";
const noShutdown = () => false;

const interruptedJob = () =>
    prisma.downloadJob.create({
        data: {
            id: "server_start_interrupted",
            userId: USER,
            subject: "Brad Sucks - Guess Who’s a Mess",
            type: "album",
            status: "processing",
            targetMbid: "rg-server-start",
            metadata: { downloadType: "library", currentSource: "soulseek" },
        },
    });

beforeAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { id: USER, username: USER, passwordHash: "x", role: "user", tokenVersion: 0 } });
});

afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.downloadJob.deleteMany({ where: { userId: USER } });
    await prisma.notification.deleteMany({ where: { userId: USER } });
});

afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER } });
    await closeEngineConnections();
});

describe("startServer", () => {
    it("fails a download the last process was running before it listens", async () => {
        const job = await interruptedJob();
        let statusWhenListening: string | undefined;

        await startServer(async () => {
            statusWhenListening = (await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } })).status;
        }, noShutdown);

        expect(statusWhenListening).toBe("failed");
    });

    it("tries a sweep that throws once more, and fails the download before it listens", async () => {
        const job = await interruptedJob();
        const real = downloadJobs.failInterrupted;
        const sweep = jest.spyOn(downloadJobs, "failInterrupted")
            .mockRejectedValueOnce(new Error("database blip"))
            .mockImplementation(real);
        const logged = expectLog("warn");
        let statusWhenListening: string | undefined;

        await startServer(async () => {
            statusWhenListening = (await prisma.downloadJob.findUniqueOrThrow({ where: { id: job.id } })).status;
        }, noShutdown);

        expect(sweep).toHaveBeenCalledTimes(2);
        expect(statusWhenListening).toBe("failed");
        expect(logged).toHaveBeenCalledWith(
            "[STARTUP] Could not fail the downloads stopped by the restart; trying once more:",
            expect.objectContaining({ message: "database blip" }),
        );
    });

    it("logs a sweep that throws twice and still listens", async () => {
        const sweep = jest.spyOn(downloadJobs, "failInterrupted").mockRejectedValue(new Error("database gone"));
        expectLog("warn");
        const logged = expectLog("error");
        const listen = jest.fn();

        await startServer(listen, noShutdown);

        expect(sweep).toHaveBeenCalledTimes(2);
        expect(listen).toHaveBeenCalledTimes(1);
        expect(logged).toHaveBeenCalledWith(
            "[STARTUP] Could not fail the downloads stopped by the restart:",
            expect.objectContaining({ message: "database gone" }),
        );
    });

    it("does not retry the sweep once a shutdown began during its pause", async () => {
        let stopping = false;
        const sweep = jest.spyOn(downloadJobs, "failInterrupted").mockImplementation(async () => {
            stopping = true;
            throw new Error("database blip");
        });
        expectLog("warn");
        const listen = jest.fn();

        await startServer(listen, () => stopping);

        expect(sweep).toHaveBeenCalledTimes(1);
        expect(listen).not.toHaveBeenCalled();
    });

    it("does not listen once a shutdown has begun", async () => {
        const listen = jest.fn();

        await startServer(listen, () => true);

        expect(listen).not.toHaveBeenCalled();
    });
});
