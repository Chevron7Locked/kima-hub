/**
 * A cycle whose read of Lidarr's history fails still replays the stored events that are not processed yet, on the
 * real test database with a Lidarr that refuses the history read.
 */

import { prisma } from "../../utils/db";
import { loadScenario, startLidarrReplay, type LidarrReplay } from "../../__tests__/helpers/lidarrReplay";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { webhookReconciliation } from "../webhookReconciliation";
import { whenWebhooksIdle } from "../../services/webhookHandlers";
import * as systemSettings from "../../utils/systemSettings";

const EVENT_ID = "lidarr-recovery-test-unprocessed";
let lidarr: LidarrReplay;

beforeEach(async () => {
    await prisma.webhookEvent.deleteMany({ where: { source: "lidarr" } });
    lidarr = await startLidarrReplay(loadScenario("missing-tracks"));
    lidarr.refuse("GET", "/api/v1/history");
    jest.spyOn(systemSettings, "getSystemSettings").mockResolvedValue(
        { lidarrEnabled: true, lidarrUrl: lidarr.url, lidarrApiKey: "key" } as never
    );
});

afterEach(async () => {
    webhookReconciliation.stop();
    jest.restoreAllMocks();
    await lidarr.close();
});

afterAll(async () => {
    await prisma.webhookEvent.deleteMany({ where: { source: "lidarr" } });
    await closeEngineConnections();
});

it("replays a stored unprocessed event when Lidarr's history cannot be read", async () => {
    await prisma.webhookEvent.create({
        data: {
            eventId: EVENT_ID, source: "lidarr", eventType: "Test", payload: { eventType: "Test" },
            createdAt: new Date(Date.now() - 5 * 60_000),
        },
    });

    webhookReconciliation.start();
    await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000;
        const poll = async () => {
            await whenWebhooksIdle();
            const row = await prisma.webhookEvent.findUnique({ where: { eventId: EVENT_ID } });
            if (row?.processed) return resolve();
            if (Date.now() > deadline) return reject(new Error("the stored event was never replayed"));
            setTimeout(poll, 50);
        };
        void poll();
    });

    expect(lidarr.asked.some((a) => a.path.includes("/history"))).toBe(true);
});
