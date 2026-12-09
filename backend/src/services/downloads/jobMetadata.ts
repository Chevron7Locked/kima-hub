/** Reads of a download job's metadata, shared by the job module and the notification policy. */

import type { Prisma } from "@prisma/client";

/** A job's metadata as a record; empty when it holds none. */
export function metadataOf(job: { metadata?: Prisma.JsonValue }): Prisma.JsonObject {
    const metadata = job.metadata;
    return metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
}

/** A metadata field's text; absent when the field is missing, blank or not text. */
export function textOf(metadata: Prisma.JsonObject, key: string): string | undefined {
    const value = metadata[key];
    return typeof value === "string" && value ? value : undefined;
}
