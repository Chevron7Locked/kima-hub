/**
 * The migrated database carries no btree index that a wider index (or the primary or a unique key) on the same
 * table already serves: one whose columns, collations, operator classes and sort order are the leading ones of another.
 */

import { prisma } from "../utils/db";

type IndexRow = {
    table: string;
    name: string;
    cols: string;
    unique: boolean;
    primary: boolean;
};

async function btreeIndexes(): Promise<IndexRow[]> {
    return prisma.$queryRaw<IndexRow[]>`
        SELECT t.relname AS "table", c.relname AS name,
               array_to_string(i.indkey::int2[], ',') || '|' || i.indcollation::text || '|' ||
                   i.indclass::text || '|' || i.indoption::text AS cols,
               i.indisunique AS "unique", i.indisprimary AS "primary"
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_am am ON am.oid = c.relam
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND am.amname = 'btree'
          AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indisvalid`;
}

/** The index's per-column parts, so a leading run of them can be compared. */
function parts(cols: string): string[][] {
    const [keys, collations, classes, options] = cols.split("|").map((s) => s.split(/[ ,]+/));
    return keys.map((k, n) => [k, collations[n], classes[n], options[n]]);
}

function servedBy(narrow: IndexRow, wide: IndexRow): boolean {
    const a = parts(narrow.cols);
    const b = parts(wide.cols);
    if (a.length > b.length) return false;
    return a.every((p, n) => p.join("/") === b[n].join("/"));
}

describe("database indexes", () => {
    it("has no secondary index that another index on its table already serves", async () => {
        const all = await btreeIndexes();
        const redundant = all
            .filter((narrow) => !narrow.unique && !narrow.primary)
            .filter((narrow) =>
                all.some((wide) => {
                    if (wide.table !== narrow.table || wide.name === narrow.name || !servedBy(narrow, wide)) return false;
                    const sameShape = parts(narrow.cols).length === parts(wide.cols).length;
                    // Two identical plain indexes: keep the one named first.
                    return !sameShape || wide.unique || wide.primary || wide.name < narrow.name;
                }),
            )
            .map((r) => r.name)
            .sort();
        expect(redundant).toEqual([]);
    });

    it("keeps Track_fileModified_idx and has none of the four unused Track indexes", async () => {
        const rows = await prisma.$queryRaw<{ indexname: string }[]>`
            SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'Track'`;
        const names = rows.map((r) => r.indexname);
        expect(names).toContain("Track_fileModified_idx");
        for (const gone of ["acousticness", "analysisMode", "danceability", "energy"]) {
            expect(names).not.toContain(`Track_${gone}_idx`);
        }
    });
});
