/**
 * Year filters. Precedence: displayYear (user override), then originalYear
 * (MusicBrainz first release), then year (file tags, may be a remaster).
 */
import { Prisma } from "@prisma/client";

/**
 * Get the effective year for an album, respecting override hierarchy.
 */
export function getEffectiveYear(album: {
    displayYear?: number | null;
    originalYear?: number | null;
    year?: number | null;
}): number | null {
    return album.displayYear ?? album.originalYear ?? album.year ?? null;
}

/**
 * Build Prisma where clause for filtering albums by decade, with the same
 * precedence as getEffectiveYear: displayYear, then originalYear, then year.
 */
export function getEffectiveDecadeWhereClause(decade: number) {
    // Year 0 is in no decade (hasDecadeSql), so decade 0 starts at 1.
    const inDecade = { gte: decade === 0 ? 1 : decade, lt: decade + 10 };
    return {
        OR: [
            { displayYear: inDecade },
            { displayYear: null, originalYear: inDecade },
            { displayYear: null, originalYear: null, year: inDecade },
        ],
    };
}

/**
 * The effective year as a SQL expression, for an album table known as `alias` (a fixed name in the query, never input).
 */
export const effectiveYearSql = (alias: string) =>
    Prisma.sql`COALESCE(${Prisma.raw(`${alias}."displayYear"`)}, ${Prisma.raw(`${alias}."originalYear"`)}, ${Prisma.raw(`${alias}.year`)})`;

/** The album's decade as a SQL expression: the effective year rounded down to a multiple of 10. */
export const effectiveDecadeSql = (alias: string) => Prisma.sql`(floor(${effectiveYearSql(alias)} / 10.0) * 10)::int`;

/** True for an album with a real year: the effective year is neither missing nor 0, so it falls in a decade. */
export const hasDecadeSql = (alias: string) =>
    Prisma.sql`(${effectiveYearSql(alias)} IS NOT NULL AND ${effectiveYearSql(alias)} <> 0)`;

/** True for an album in `decade` (a multiple of 10), the SQL counterpart of getEffectiveDecadeWhereClause. */
export const inDecadeSql = (alias: string, decade: number) =>
    Prisma.sql`(${hasDecadeSql(alias)} AND ${effectiveDecadeSql(alias)} = ${decade})`;
