/**
 * Wiping the enrichment clears what the six enrichment steps worked out and nothing else: the library, which
 * recording and artist each file is, artist images, user edits, playlists, plays and likes stay.
 */
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { wipeEnrichment } from "../enrichmentRestart";
import { redisClient } from "../../utils/redis";
import { trackQueue, vibeQueue } from "../../workers/enrichmentQueues";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { AXIS_ZERO, insertEmbeddings } from "../../__tests__/helpers/embeddingFixtures";

// The beforeAll seeds an enriched library of real rows and each wipe moves them; that blows Jest's 5-s default
// on a loaded host while passing alone (ticket 153).
jest.setTimeout(120_000);

const P = "cwipe";
const ALBUM_VERDICT_KEY = `acoustid:album-vote:${P}alb`;
const ACOUSTID_REPLY_KEY = `acoustid:lookup:200:${P}`;

async function cleanup() {
    await prisma.$executeRawUnsafe(`DELETE FROM matching_state`);
    await prisma.$executeRawUnsafe(`DELETE FROM "EnrichmentFailure" WHERE "entityId" LIKE '${P}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Playlist" WHERE id LIKE '${P}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id LIKE '${P}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Track" WHERE id LIKE '${P}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Album" WHERE id LIKE '${P}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Artist" WHERE id LIKE '${P}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Genre" WHERE name LIKE '${P}%'`);
}

beforeAll(async () => {
    await cleanup();
    await prisma.artist.create({
        data: {
            id: `${P}art1`, name: "Wipe One", identityKey: `${P}-1`, mbid: `${P}-mbid-1`,
            summary: "An old bio", genres: ["rock"], similarArtistsJson: [{ name: "Wipe Two" }],
            heroUrl: "/images/one.jpg", userSummary: "My own words", hasUserOverrides: true,
            lastEnriched: new Date(), enrichmentStatus: "completed",
        },
    });
    await prisma.artist.create({ data: { id: `${P}art2`, name: "Wipe Two", identityKey: `${P}-2` } });
    await prisma.similarArtist.create({ data: { fromArtistId: `${P}art1`, toArtistId: `${P}art2` } });
    await prisma.album.create({
        data: { id: `${P}alb`, artistId: `${P}art1`, rgMbid: `${P}-rg`, title: "Wipe Album", primaryType: "Album" },
    });
    await prisma.track.create({
        data: {
            id: `${P}trk`, albumId: `${P}alb`, title: "Wipe Track", trackNo: 1, duration: 200,
            filePath: `/tmp/${P}.flac`, fileModified: new Date(), fileSize: 1000,
            bpm: 120, energy: 0.8, valence: 0.4, moodTags: ["happy"], essentiaGenres: ["rock"],
            analysisStatus: "completed", analysisVersion: "2.1b6-enhanced-v3", analyzedAt: new Date(),
            vibeAnalysisStatus: "completed", recordingMbid: `${P}-rec`, acoustidFingerprint: "AQAA",
            isrc: "GBAYE0601498", isrcSource: "musicbrainz", displayTitle: "My Title", hasUserOverrides: true,
        },
    });
    await insertEmbeddings([{ trackId: `${P}trk`, vector: AXIS_ZERO }]);
    await prisma.$executeRawUnsafe(
        `INSERT INTO matching_feel (track_id, embedded_at, probe, valence, arousal)
         SELECT track_id, analyzed_at, 'p', 0.5, 0.5 FROM track_embeddings WHERE track_id = $1`, `${P}trk`,
    );
    await prisma.$executeRawUnsafe(
        `INSERT INTO matching_map (track_id, embedded_at, x, y, z, colour, laid_out)
         SELECT track_id, analyzed_at, 1, 2, 3, 0.5, true FROM track_embeddings WHERE track_id = $1`, `${P}trk`,
    );
    await prisma.$executeRawUnsafe(
        `INSERT INTO matching_state (id, version, fingerprint, "trackCount", "feelMeanValence", "feelMeanArousal",
             "feelSdValence", "feelSdArousal", "soundSpread", "genreSpread", "genreWeight", genres)
         VALUES ('default', 'v', 'f', 1, 0.5, 0.5, 0.1, 0.1, 0.9, 0.5, 0.2, '{}'::jsonb)`,
    );
    for (const stage of ["recording", "analysis", "embedding"]) {
        await prisma.trackStage.create({
            data: { id: `${P}trk__${stage}`, trackId: `${P}trk`, stage, status: "done", attempt: 1, retryable: false },
        });
    }
    const genre = await prisma.genre.upsert({ where: { name: `${P}-genre` }, create: { name: `${P}-genre` }, update: {} });
    await prisma.trackGenre.create({ data: { trackId: `${P}trk`, genreId: genre.id } });
    await prisma.track.create({
        data: {
            id: `${P}gone`, albumId: `${P}alb`, title: "Gone Track", trackNo: 2, duration: 200,
            filePath: `/tmp/${P}-gone.flac`, fileModified: new Date(), fileSize: 1000,
            analysisStatus: "completed", vibeAnalysisStatus: "completed", missingSince: new Date(),
        },
    });
    for (const stage of ["analysis", "embedding"]) {
        await prisma.trackStage.create({
            data: { id: `${P}gone__${stage}`, trackId: `${P}gone`, stage, status: "done", attempt: 1, retryable: false },
        });
    }
    for (const entityType of ["track", "audio", "vibe", "artist"]) {
        await prisma.enrichmentFailure.create({ data: { entityType, entityId: `${P}-${entityType}` } });
    }
    await prisma.user.create({ data: { id: `${P}usr`, username: `${P}-user`, passwordHash: "x" } });
    await prisma.playlist.create({ data: { id: `${P}pl`, userId: `${P}usr`, name: "Mine" } });
    await prisma.playlistItem.create({ data: { playlistId: `${P}pl`, trackId: `${P}trk`, sort: 0 } });
    await prisma.play.create({ data: { userId: `${P}usr`, trackId: `${P}trk` } });
    await prisma.likedTrack.create({ data: { userId: `${P}usr`, trackId: `${P}trk` } });
    await prisma.track.create({
        data: {
            id: `${P}asking`, albumId: `${P}alb`, title: "Being Asked", trackNo: 3, duration: 200,
            filePath: `/tmp/${P}-asking.flac`, fileModified: new Date(), fileSize: 1000,
        },
    });
    await prisma.trackStage.create({
        data: {
            id: `${P}asking__recording`, trackId: `${P}asking`, stage: "recording", status: "working",
            attempt: 4, retryable: true, startedAt: new Date(), failures: 2,
            // What the attempt before this one failed with.
            lastErrorCode: "TIMEOUT", lastErrorMessage: "MusicBrainz did not answer", failureClass: "TRANSIENT",
        },
    });
    await prisma.track.create({
        data: {
            id: `${P}aside`, albumId: `${P}alb`, title: "Set Aside", trackNo: 4, duration: 200,
            filePath: `/tmp/${P}-aside.flac`, fileModified: new Date(), fileSize: 1000,
            analysisStatus: "failed", analysisError: "corrupt", vibeAnalysisStatus: "failed",
        },
    });
    for (const stage of ["analysis", "embedding"]) {
        await prisma.trackStage.create({
            data: {
                id: `${P}aside__${stage}`, trackId: `${P}aside`, stage, status: "blocked", attempt: 4, retryable: false,
                decidedAt: new Date(), decidedBy: "resolved-via-failures-api",
            },
        });
    }
    // A run that got this far before keeps its finished job for an hour; adding the same id again would be a no-op.
    await trackQueue.remove(`${P}asking-recording-4-r0`);
    await vibeQueue.remove(`${P}-vibe-1-r0`);
    await trackQueue.add("enrich", { trackId: `${P}asking` }, { jobId: `${P}asking-recording-4-r0` });
    await redisClient.rpush("audio:analysis:queue", JSON.stringify({ trackId: `${P}trk`, jobId: `${P}-1-r0` }));
    await vibeQueue.add("embed", { trackId: `${P}trk` }, { jobId: `${P}-vibe-1-r0` });
    // A remembered album verdict and a saved AcoustID reply.
    await redisClient.setex(ALBUM_VERDICT_KEY, 7 * 24 * 3600, JSON.stringify({ signature: "s", outcome: "no-agreeing-album" }));
    await redisClient.setex(ACOUSTID_REPLY_KEY, 7 * 24 * 3600, JSON.stringify({ results: [] }));

    await wipeEnrichment();
});

afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
    await closeEngineConnections();
});

describe("wiping the enrichment", () => {
    it("drops the analysis and sound-vector jobs queued for the old questions", async () => {
        expect(await redisClient.llen("audio:analysis:queue")).toBe(0);
        expect(await vibeQueue.getJob(`${P}-vibe-1-r0`)).toBeUndefined();
    });

    it("reopens an identification claimed when the wipe came, along with dropping its queued job", async () => {
        expect(await trackQueue.getJob(`${P}asking-recording-4-r0`)).toBeUndefined();
        const stage = await prisma.trackStage.findUniqueOrThrow({ where: { id: `${P}asking__recording` } });
        expect(stage).toMatchObject({
            status: "pending", attempt: 4, startedAt: null,
            failures: 0, lastErrorCode: null, lastErrorMessage: null, failureClass: null,
        });
    });

    it("clears sound vectors, feel, the map and the library statistics", async () => {
        const counts = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
            `SELECT (SELECT count(*) FROM track_embeddings WHERE track_id = $1)::int
                  + (SELECT count(*) FROM matching_feel WHERE track_id = $1)::int
                  + (SELECT count(*) FROM matching_map WHERE track_id = $1)::int
                  + (SELECT count(*) FROM matching_state)::int AS n`,
            `${P}trk`,
        );
        expect(counts[0].n).toBe(0);
    });

    it("clears every track's analysis and sends it back through analysis and embedding", async () => {
        const t = await prisma.track.findUniqueOrThrow({ where: { id: `${P}trk` } });
        expect(t).toMatchObject({
            bpm: null, energy: null, valence: null, moodTags: [], essentiaGenres: [],
            analysisStatus: "pending", analysisVersion: null, analyzedAt: null, vibeAnalysisStatus: "pending",
        });
        const stages = await prisma.trackStage.findMany({ where: { trackId: `${P}trk` }, orderBy: { stage: "asc" } });
        expect(stages.map((s) => [s.stage, s.status, s.retryable])).toEqual([
            ["analysis", "pending", true],
            ["embedding", "pending", true],
            ["recording", "pending", true],
        ]);
    });

    it("leaves analysis and sound vectors a person set aside as they left them", async () => {
        const stages = await prisma.trackStage.findMany({ where: { trackId: `${P}aside` }, orderBy: { stage: "asc" } });
        expect(stages.map((s) => [s.stage, s.status, s.decidedBy])).toEqual([
            ["analysis", "blocked", "resolved-via-failures-api"],
            ["embedding", "blocked", "resolved-via-failures-api"],
        ]);
        const t = await prisma.track.findUniqueOrThrow({ where: { id: `${P}aside` } });
        expect(t).toMatchObject({ analysisStatus: "failed", analysisError: "corrupt", vibeAnalysisStatus: "failed" });
    });

    it("leaves a track whose file is gone closed as missing, so nothing waits on it", async () => {
        const stages = await prisma.trackStage.findMany({ where: { trackId: `${P}gone` }, orderBy: { stage: "asc" } });
        expect(stages.map((s) => [s.stage, s.status, s.failureClass, s.retryable])).toEqual([
            ["analysis", "failed", "FILE_MISSING", false],
            ["embedding", "failed", "FILE_MISSING", false],
        ]);
    });

    it("clears artist bios, genres and similar artists, and sends artists back through enrichment", async () => {
        const a = await prisma.artist.findUniqueOrThrow({ where: { id: `${P}art1` } });
        expect(a).toMatchObject({ summary: null, genres: null, similarArtistsJson: null, lastEnriched: null, enrichmentStatus: "pending" });
        expect(await prisma.similarArtist.count({ where: { fromArtistId: `${P}art1` } })).toBe(0);
    });

    it("clears the failures of the wiped steps, and only those", async () => {
        const left = await prisma.enrichmentFailure.findMany({ where: { entityId: { startsWith: P } } });
        expect(left.map((f) => f.entityType)).toEqual(["track"]);
    });

    it("asks identification again: the recording, its ISRC and its genres are cleared, the fingerprint kept", async () => {
        const t = await prisma.track.findUniqueOrThrow({ where: { id: `${P}trk` } });
        expect(t).toMatchObject({ recordingMbid: null, isrc: null, isrcSource: null, acoustidFingerprint: "AQAA" });
        expect(await prisma.trackGenre.count({ where: { trackId: `${P}trk` } })).toBe(0);
        const stage = await prisma.trackStage.findUniqueOrThrow({ where: { id: `${P}trk__recording` } });
        expect(stage.status).toBe("pending");
    });

    it("forgets the remembered album verdicts so every untagged album is voted on again, and keeps the saved AcoustID replies", async () => {
        expect(await redisClient.get(ALBUM_VERDICT_KEY)).toBeNull();
        expect(await redisClient.get(ACOUSTID_REPLY_KEY)).not.toBeNull();
    });

    it("keeps the artist's id for the artist step to check, images, edits, playlists, plays and likes", async () => {
        const t = await prisma.track.findUniqueOrThrow({ where: { id: `${P}trk` } });
        expect(t).toMatchObject({ displayTitle: "My Title", hasUserOverrides: true });
        const a = await prisma.artist.findUniqueOrThrow({ where: { id: `${P}art1` } });
        expect(a).toMatchObject({ mbid: `${P}-mbid-1`, heroUrl: "/images/one.jpg", userSummary: "My own words", hasUserOverrides: true });
        expect(await prisma.album.count({ where: { id: `${P}alb`, rgMbid: `${P}-rg` } })).toBe(1);
        expect(await prisma.playlistItem.count({ where: { playlistId: `${P}pl` } })).toBe(1);
        expect(await prisma.play.count({ where: { userId: `${P}usr` } })).toBe(1);
        expect(await prisma.likedTrack.count({ where: { userId: `${P}usr` } })).toBe(1);
    });
});

describe("a wipe beside the moves of the stage module", () => {
    afterEach(() => jest.restoreAllMocks());

    async function waitUntilBlocked(): Promise<void> {
        for (let i = 0; i < 400; i++) {
            const [row] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
                `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE NOT l.granted AND a.datname = current_database()`,
            );
            if (row.n > 0) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error("nothing ever blocked on a lock");
    }

    it("takes the records of a song whose file is gone before it writes any song row, so a move holding one of them and then writing the row is not caught in a deadlock", async () => {
        // The fingerprint record is not one the wipe resets: only the closure at its end reaches it.
        await prisma.trackStage.upsert({
            where: { trackId_stage: { trackId: `${P}gone`, stage: "fingerprint" } },
            create: { id: `${P}gone__fingerprint`, trackId: `${P}gone`, stage: "fingerprint", status: "pending" },
            update: { status: "pending" },
        });

        // The wipe's one more run would hide a deadlock; it must not have needed it.
        const warned = jest.spyOn(logger, "warn");
        let wiping!: Promise<unknown>;
        await prisma.$transaction(async (tx) => {
            await tx.$queryRawUnsafe(`SELECT id FROM "TrackStage" WHERE id = $1 FOR UPDATE`, `${P}gone__fingerprint`);
            wiping = wipeEnrichment();
            wiping.catch(() => undefined);
            await waitUntilBlocked();
            await tx.$executeRawUnsafe(`UPDATE "Track" SET "analysisStatus" = 'processing' WHERE id = $1`, `${P}gone`);
        }, { timeout: 30_000 });
        await expect(wiping).resolves.toBeDefined();
        expect(warned).not.toHaveBeenCalledWith(expect.stringMatching(/lost a transaction conflict/));

        const stage = await prisma.trackStage.findUniqueOrThrow({ where: { id: `${P}gone__fingerprint` } });
        expect(stage).toMatchObject({ status: "failed", failureClass: "FILE_MISSING" });
    }, 60_000);

    it("runs once more when Postgres ends it for a conflict, and not for any other failure", async () => {
        const deadlock = () => Object.assign(new Error("deadlock detected"), { code: "P2010", meta: { code: "40P01" } });
        const spy = jest.spyOn(prisma, "$transaction").mockRejectedValueOnce(deadlock() as never);
        await expect(wipeEnrichment()).resolves.toMatchObject({ artists: expect.any(Number) });
        expect(spy).toHaveBeenCalledTimes(2);

        spy.mockReset();
        spy.mockRejectedValueOnce(new Error("connection reset") as never);
        await expect(wipeEnrichment()).rejects.toThrow("connection reset");
        expect(spy).toHaveBeenCalledTimes(1);
    }, 60_000);
});
