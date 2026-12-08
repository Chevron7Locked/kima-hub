/**
 * A re-decide drops the jobs queued for the questions it reopens, so a claim it took back cannot still run from the
 * queue beside the one that replaces it. Real test database, real Redis and real queues.
 */
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { trackQueue, vibeQueue } from "../enrichmentQueues";
import { redecideEverything, STAGE_QUEUES } from "../unifiedEnrichment";
import * as stageRecords from "../../services/stages/stageRecords";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const P = "rdq";
const T = `${P}_t`;
const KNOWN = `${P}_known`;

async function wipe(): Promise<void> {
    await prisma.$executeRawUnsafe(`DELETE FROM "TrackStage" WHERE "trackId" IN ($1, $2)`, T, KNOWN);
    await prisma.$executeRawUnsafe(`DELETE FROM "Track" WHERE id IN ($1, $2)`, T, KNOWN);
    await prisma.$executeRawUnsafe(`DELETE FROM "Album" WHERE id = $1`, `${P}_alb`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Artist" WHERE id = $1`, `${P}_art`);
}

beforeAll(async () => {
    await wipe();
    await prisma.artist.create({ data: { id: `${P}_art`, name: "Queued", identityKey: `${P}_a` } });
    await prisma.album.create({
        data: { id: `${P}_alb`, rgMbid: `${P}_rg`, artistId: `${P}_art`, title: "Queued", primaryType: "Album" },
    });
    await prisma.track.create({
        data: {
            id: T, albumId: `${P}_alb`, title: "Queued", trackNo: 1, duration: 180, filePath: `/tmp/${T}.flac`,
            fileModified: new Date(), fileSize: 1000, analysisStatus: "pending", vibeAnalysisStatus: "pending",
        },
    });
    // A song already identified: its recording answer is kept by a re-decide, whatever its record is doing.
    await prisma.track.create({
        data: {
            id: KNOWN, albumId: `${P}_alb`, title: "Known", trackNo: 2, duration: 180, filePath: `/tmp/${KNOWN}.flac`,
            fileModified: new Date(), fileSize: 1000, recordingMbid: `${P}-recording`,
        },
    });
});

afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
    await closeEngineConnections();
});

describe("re-deciding everything with jobs queued", () => {
    it("drops the queued job of every claim it takes back, and leaves their records pending", async () => {
        const jobs: Record<"recording" | "analysis" | "embedding", string> = {} as never;
        for (const stage of ["recording", "analysis", "embedding"] as const) {
            await prisma.trackStage.create({
                data: {
                    id: `${T}__${stage}`, trackId: T, stage, status: "pending", source: "test", attempt: 1,
                    retryable: true, evidence: {},
                },
            });
            const held = await stageRecords.claim(T, stage, { jobKey: `${P}-${stage}` });
            if (held.kind !== "claimed") throw new Error("expected a claim");
            jobs[stage] = held.jobId;
        }
        await trackQueue.remove(jobs.recording);
        await vibeQueue.remove(jobs.embedding);
        await redisClient.del(STAGE_QUEUES.analysis);
        await trackQueue.add("enrich", { trackId: T }, { jobId: jobs.recording });
        await redisClient.rpush(STAGE_QUEUES.analysis, JSON.stringify({ trackId: T, jobId: jobs.analysis }));
        await vibeQueue.add("embed", { trackId: T }, { jobId: jobs.embedding });

        await redecideEverything();

        expect(await redisClient.llen(STAGE_QUEUES.analysis)).toBe(0);
        expect(await trackQueue.getJob(jobs.recording)).toBeUndefined();
        expect(await vibeQueue.getJob(jobs.embedding)).toBeUndefined();
        for (const stage of ["recording", "analysis", "embedding"]) {
            const row = await prisma.trackStage.findUniqueOrThrow({ where: { trackId_stage: { trackId: T, stage } } });
            expect(row.status).toBe("pending");
            expect(row.startedAt).toBeNull();
        }
    });

    it("does not leave a kept recording claimed with no job: it is reopened too, its answer untouched", async () => {
        await prisma.trackStage.create({
            data: {
                id: `${KNOWN}__recording`, trackId: KNOWN, stage: "recording", status: "pending", source: "test",
                attempt: 1, retryable: true, evidence: { reason: "kept" },
            },
        });
        const held = await stageRecords.claim(KNOWN, "recording", { jobKey: `${P}-known` });
        if (held.kind !== "claimed") throw new Error("expected a claim");
        await trackQueue.remove(held.jobId);
        await trackQueue.add("enrich", { trackId: KNOWN }, { jobId: held.jobId });

        await redecideEverything();

        expect(await trackQueue.getJob(held.jobId)).toBeUndefined();
        const row = await prisma.trackStage.findUniqueOrThrow({
            where: { trackId_stage: { trackId: KNOWN, stage: "recording" } },
        });
        expect(row.status).toBe("pending");
        expect(row.startedAt).toBeNull();
        expect(row.evidence).toEqual({ reason: "kept" });
        const track = await prisma.track.findUniqueOrThrow({ where: { id: KNOWN } });
        expect(track.recordingMbid).toBe(`${P}-recording`);
    });
});
