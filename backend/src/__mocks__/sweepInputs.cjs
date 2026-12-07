/**
 * What the global sweeps (`queueCleaner.recoverStuckWork`, `retryReleasesOwed`) read, left behind by a test file: the
 * next file in the worker shares its database. `sweepInputsLeft(clients)` asks through a Prisma client the file
 * opened and answers one line per leftover kind, [] for none or when no client could ask. A failed query other than a
 * missing table throws, so the guard cannot turn itself off.
 */
const QUERIES = [
    ['release(s) owed to Lidarr (LidarrReleaseOwed)', 'SELECT count(*)::int AS n FROM "LidarrReleaseOwed"'],
    [
        'download job(s) owing Lidarr a stop (DownloadJob.metadata.stopOwed)',
        `SELECT count(*)::int AS n FROM "DownloadJob" WHERE coalesce(jsonb_typeof(metadata -> 'stopOwed' -> 'reason') = 'string', false)`,
    ],
    [
        'discovery batch(es) downloading or scanning (DiscoveryBatch)',
        `SELECT count(*)::int AS n FROM "DiscoveryBatch" WHERE status IN ('downloading', 'scanning')`,
    ],
    [
        'Spotify import(s) pending, scanning, downloading, cancelled or failed (SpotifyImportJob)',
        `SELECT count(*)::int AS n FROM "SpotifyImportJob"
          WHERE status IN ('pending', 'scanning', 'downloading', 'cancelled', 'failed')`,
    ],
    [
        'download job(s) pending or processing (DownloadJob)',
        `SELECT count(*)::int AS n FROM "DownloadJob" WHERE status IN ('pending', 'processing')`,
    ],
];

const NO_TABLE = '42P01';

async function sweepInputsLeft(clients) {
    const client = clients.find((c) => typeof c.$queryRawUnsafe === 'function');
    if (!client) return [];
    const left = [];
    for (const [what, sql] of QUERIES) {
        let rows;
        try {
            rows = await client.$queryRawUnsafe(sql);
        } catch (error) {
            if (error && error.meta && error.meta.code === NO_TABLE) continue; // a schema this file never built
            throw error;
        }
        if (!Array.isArray(rows)) return left; // a mocked client: there is no database to ask
        if (rows[0].n > 0) left.push(`${rows[0].n} ${what}`);
    }
    return left;
}

module.exports = { sweepInputsLeft };
