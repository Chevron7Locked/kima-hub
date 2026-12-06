/**
 * Updates a DiscoveryBatch under a version check, retrying when another process wrote first.
 * A batch that has left the expected status stops the write at once: only a lost version race retries.
 * A retry given a transaction never sleeps, so the open transaction is not held for the backoff.
 * lockBatch is the module's other function: the batch row's write lock, shared to order the week's writers (the
 * completion move, a job retry, the playlist build), answering the week's status as the lock reads it (null: none).
 * RUNNING_BATCH_STATUSES names the statuses a week can still leave, so readers and writers share one set.
 * STUCK_WEEK_LIMIT_MS is the age past which a week is failed whatever its downloads are doing.
 */

import { prisma } from '../../utils/db';
import { logger } from '../../utils/logger';
import { Prisma } from '@prisma/client';

/** The statuses a week is still running in: the only ones a failed-week move may take it out of. */
export const RUNNING_BATCH_STATUSES = ["downloading", "scanning"];

/** The 2 h absolute limit: a week older than this is force-failed by the stuck-week check. */
export const STUCK_WEEK_LIMIT_MS = 2 * 60 * 60 * 1000;

export interface BatchUpdateData {
    status?: string;
    expectedStatus?: string;
    totalAlbums?: number;
    completedAlbums?: number;
    failedAlbums?: number;
    finalSongCount?: number;
    errorMessage?: string | null;
    completedAt?: Date;
    scanStartedAt?: Date;
}

export interface BatchUpdateResult {
    success: boolean;
    version?: number;
    retries: number;
    error?: string;
}

export interface UpdateOptions {
    maxRetries?: number;
    retryDelayMs?: number;
}

type BatchTx = Omit<
    Prisma.TransactionClient,
    '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

/**
 * Takes the batch row's write lock for the caller's transaction and answers the week's status, read under the lock
 * (null: no such week). checkBatchCompletion holds it across its jobs re-read and move; a retry of the week's job
 * takes it before claiming (jobs.retryOnce), ordering the two; the playlist build takes it before writing anything.
 */
export async function lockBatch(tx: BatchTx, batchId: string): Promise<string | null> {
    const rows = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM "DiscoveryBatch" WHERE id = ${batchId} FOR UPDATE`;
    return rows[0]?.status ?? null;
}

const DEFAULT_MAX_RETRIES = 10;
const DEFAULT_RETRY_DELAY_MS = 50;

export async function updateBatchStatus(
    batchId: string,
    data: BatchUpdateData,
    options: UpdateOptions = {},
    tx?: BatchTx
): Promise<BatchUpdateResult> {
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const client = tx ?? prisma;

    let retries = 0;

    for (;;) {
        try {
            const current = await client.discoveryBatch.findUnique({
                where: { id: batchId },
                select: { version: true },
            });

            if (!current) {
                return {
                    success: false,
                    retries,
                    error: `Batch ${batchId} not found`,
                };
            }

            const currentVersion = current.version ?? 0;
            const nextVersion = currentVersion + 1;

            const { expectedStatus, ...updateData } = data;

            const updated = await client.discoveryBatch.update({
                where: {
                    id: batchId,
                    version: currentVersion,
                    ...(expectedStatus ? { status: expectedStatus } : {}),
                },
                data: {
                    ...updateData,
                    version: nextVersion,
                },
            });

            return {
                success: true,
                version: updated.version ?? nextVersion,
                retries,
            };
        } catch (error: any) {
            const isVersionConflict =
                error.code === 'P2025' ||
                error.message?.includes('Record to update not found');

            if (isVersionConflict) {
                if (data.expectedStatus) {
                    const freshRow = await client.discoveryBatch.findUnique({
                        where: { id: batchId },
                        select: { status: true },
                    });
                    if (freshRow && freshRow.status !== data.expectedStatus) {
                        return {
                            success: false,
                            retries,
                            error: `Batch is ${freshRow.status}, not ${data.expectedStatus}`,
                        };
                    }
                }

                if (retries >= maxRetries) {
                    logger.warn(
                        `[OptimisticLock] Max retries (${maxRetries}) reached for batch ${batchId}`
                    );
                    return {
                        success: false,
                        retries,
                        error: `Max retries reached after ${maxRetries} retries`,
                    };
                }

                retries++;

                if (!tx) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, retryDelayMs * Math.random())
                    );
                }
            } else {
                logger.error(
                    `[OptimisticLock] Unexpected error updating batch ${batchId}:`,
                    error
                );
                return {
                    success: false,
                    retries,
                    error: `Unexpected error: ${error.message}`,
                };
            }
        }
    }
}
