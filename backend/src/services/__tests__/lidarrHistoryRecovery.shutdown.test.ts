/**
 * Recovery during shutdown: it stops at the first event, which stays stored and unprocessed for the next start to
 * replay, and nothing is counted as recovered.
 */

import { prisma } from "../../utils/db";
import { loadScenario, startLidarrReplay, type LidarrReplay } from "../../__tests__/helpers/lidarrReplay";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { recoverMissedEvents } from "../lidarrHistoryRecovery";
import { stopWebhookProcessing } from "../webhookHandlers";

const recorded = loadScenario("missing-tracks");
const historyRead = recorded.exchanges.find((e) => e.path.includes("/history/since") && e.path.includes("eventType=7"))!;
let lidarr: LidarrReplay;

beforeEach(async () => {
    await prisma.webhookEvent.deleteMany({ where: { source: "lidarr" } });
    lidarr = await startLidarrReplay(recorded);
    lidarr.at(historyRead.seq);
});

afterEach(async () => {
    await lidarr.close();
});

afterAll(async () => {
    await prisma.webhookEvent.deleteMany({ where: { source: "lidarr" } });
    await closeEngineConnections();
});

it("counts no event as recovered when shutdown stopped their processing", async () => {
    stopWebhookProcessing();

    expect(await recoverMissedEvents(lidarr.url, "key")).toBe(0);

    const stored = await prisma.webhookEvent.findMany({ where: { source: "lidarr" } });
    // The first stored event is left unprocessed, and the rest of the history is not read into the store.
    expect(stored).toHaveLength(1);
    expect(stored[0].processed).toBe(false);
});
