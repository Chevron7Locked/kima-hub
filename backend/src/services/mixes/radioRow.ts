/**
 * The radio stations a page shows, each with its cover, in one reply: which stations exist (the vibe analyzer, the mood
 * stations, the library's genres and decades) and their covers are all known here, so a page draws its tiles once,
 * covers in place, like any other row. Each listener's covers are also picked ahead at the start of their day.
 */
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { dropKeysMatching, scanKeys } from "../../utils/redisKeys";
import { libraryGenreTotals } from "../../utils/genreSql";
import { effectiveDecadeSql, hasDecadeSql } from "../../utils/dateFilters";
import { playableSongSql } from "../../utils/playableSong";
import { featureDetection } from "../featureDetection";
import { moodStationList } from "./stations";
import { nightZone } from "./nightPlays";
import { localDay, stationCovers, type CoverStation } from "./stationCovers";

/** A genre or decade becomes a station once it has this many library songs. */
const MIN_STATION_SONGS = 15;
/** The most genres the radio page lists. */
const MAX_GENRES = 20;
/** The home row's share of them. */
const HOME_GENRES = 6;
const HOME_DECADES = 4;

export const RADIO_ROW_SCOPES = ["home", "all"] as const;
export type RadioRowScope = (typeof RADIO_ROW_SCOPES)[number];

export interface RadioRowStation {
    type: CoverStation["type"];
    value: string | null;
    /** Mood stations: their name and the line generated from their recipe. */
    name?: string;
    description?: string;
    /** Genre and decade stations: their library songs. */
    count?: number;
    cover: string | null;
}

/**
 * The library's genres with enough songs for a station, most songs first (libraryGenreTotals is the shared tally,
 * counted from playable songs).
 */
export async function libraryGenres(): Promise<{ genre: string; count: number }[]> {
    return (await libraryGenreTotals())
        .filter((g) => g.songs >= MIN_STATION_SONGS)
        .map((g) => ({ genre: g.name.toLowerCase(), count: g.songs }))
        .sort((x, y) => y.count - x.count || (x.genre < y.genre ? -1 : x.genre > y.genre ? 1 : 0))
        .slice(0, MAX_GENRES);
}

/**
 * The library's decades with enough songs for a station, newest first, counted from playable songs. An album's decade
 * is its effective year's; one with no year, or year 0, is in none.
 */
export async function libraryDecades(): Promise<{ decade: number; count: number }[]> {
    return prisma.$queryRaw<{ decade: number; count: number }[]>`
        SELECT ${effectiveDecadeSql("a")} AS decade, count(*)::int AS count
        FROM "Track" t
        JOIN "Album" a ON a.id = t."albumId"
        WHERE ${playableSongSql("t", "a")}
          AND ${hasDecadeSql("a")}
        GROUP BY 1
        HAVING count(*) >= ${MIN_STATION_SONGS}
        ORDER BY 1 DESC`;
}

/** The stations of a page, in the order the tiles show: quick start, moods, genres, decades. */
async function rowStations(scope: RadioRowScope): Promise<Omit<RadioRowStation, "cover">[]> {
    const [{ vibeEmbeddings }, genres, decades] = await Promise.all([
        featureDetection.getFeatures(),
        libraryGenres(),
        libraryDecades(),
    ]);
    const home = scope === "home";
    // Workout and the mood stations play from the learned moods, which need the vibe analyzer's sound vectors.
    return [
        { type: "all", value: null },
        ...(vibeEmbeddings ? [{ type: "workout" as const, value: null }] : []),
        { type: "discovery", value: null },
        { type: "favorites", value: null },
        ...(vibeEmbeddings ? moodStationList().map((m) => ({ type: "mood" as const, ...m })) : []),
        ...(home ? genres.slice(0, HOME_GENRES) : genres).map((g) => ({ type: "genre" as const, value: g.genre, count: g.count })),
        ...(home ? decades.slice(0, HOME_DECADES) : decades).map((d) => ({ type: "decade" as const, value: String(d.decade), count: d.count })),
    ];
}

const zoneKey = (listener: string) => `radiocover:tz:${listener}`;
const warmedKey = (listener: string, day: string) => `radiocover:warm:${listener}:${day}`;
/** How long after their last visit a listener's covers are still picked ahead. */
const ZONE_SECONDS = 7 * 24 * 3600;

/** A page's stations and this listener's covers for them today; the zone is kept for picking ahead. */
export async function radioRow(listener: string, tz: unknown, scope: RadioRowScope): Promise<RadioRowStation[]> {
    const zone = await nightZone(typeof tz === "string" ? tz : undefined);
    redisClient.set(zoneKey(listener), zone, "EX", ZONE_SECONDS).catch((error: unknown) => {
        logger.debug(`[RadioRow] zone not kept: ${error instanceof Error ? error.message : error}`);
    });
    return withCovers(await rowStations(scope), listener, zone);
}

async function withCovers(stations: Omit<RadioRowStation, "cover">[], listener: string, zone: string): Promise<RadioRowStation[]> {
    const covers = await stationCovers(
        stations.map((s) => ({ type: s.type, value: s.value ?? undefined })),
        listener,
        zone,
    );
    return stations.map((s, i) => ({ ...s, cover: covers[i] }));
}

/**
 * Drops every listener's picks for the day, for when the stored cover addresses they hold have changed. The zones stay,
 * so the next cycle picks again for each of them; returns how many keys went.
 */
export async function dropPickedCovers(): Promise<number> {
    return dropKeysMatching(redisClient, "radiocover:*", (key) => !key.startsWith(zoneKey("")));
}

/**
 * Picks the day's covers for every listener whose day has begun since their last pick, in the zone they last asked from
 * (within a week of their last visit). The radio page's list holds the home row's, so one pick serves both.
 */
export async function warmRadioCovers(): Promise<void> {
    const keys = await scanKeys(redisClient, zoneKey("*"));
    if (keys.length === 0) return;
    const stations = await rowStations("all");
    for (const key of keys) {
        const listener = key.slice(zoneKey("").length);
        try {
            const zone = await redisClient.get(key);
            if (!zone) continue;
            const { day, secondsLeft } = localDay(zone);
            if (await redisClient.exists(warmedKey(listener, day))) continue;
            if (!(await prisma.user.findUnique({ where: { id: listener }, select: { id: true } }))) {
                await redisClient.del(key);
                continue;
            }
            const row = await withCovers(stations, listener, zone);
            // A pick that found no cover at all (a failing database, an empty library) is tried again next cycle.
            if (row.some((s) => s.cover)) await redisClient.set(warmedKey(listener, day), "1", "EX", secondsLeft);
        } catch (error) {
            logger.warn(`[RadioRow] covers not picked ahead for ${listener}: ${error instanceof Error ? error.message : error}`);
        }
    }
}
