import { z } from "zod";

const MAX_LIMIT = 10000;

/**
 * A page size from a query value: `fallback` when absent or not a number, at least 1, never above `max` (10000 unless
 * the route sets less). A negative value would make Prisma read from the end of the set, so it is clamped.
 */
export function parseLimit(raw: unknown, fallback: number, max = MAX_LIMIT): number {
  return Math.max(1, Math.min(parseInt(raw as string, 10) || fallback, max));
}

/**
 * Where a page starts from a query value: 0 when absent, not a number or negative (the database refuses a negative
 * one).
 */
export function parseOffset(raw: unknown): number {
  return Math.max(0, parseInt(raw as string, 10) || 0);
}

/** `parseLimit` as a schema field: text or a number, so a repeated query value or an object is refused. */
export const limitField = (fallback: number, max = MAX_LIMIT) =>
  z.union([z.string(), z.number()]).nullish().transform((raw) => parseLimit(raw, fallback, max));

/** `parseOffset` as a schema field, refusing what `limitField` refuses. */
export const offsetField = z.union([z.string(), z.number()]).nullish().transform(parseOffset);
