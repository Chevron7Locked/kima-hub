/** Logging for discovery batch operations, persisted to the database. */

import { prisma } from '../../utils/db';
import { logger } from '../../utils/logger';

export interface BatchLogEntry {
    timestamp: string;
    level: 'info' | 'warn' | 'error';
    message: string;
}

export class DiscoveryBatchLogger {
    private readonly MAX_LOG_ENTRIES = 100;

    /**
     * Appends one entry to the week's log in a single statement, so overlapping writers all land; the log keeps
     * its newest 100 entries, oldest first. A missing week is a no-op, and a failed write is logged, never thrown.
     */
    async addLog(
        batchId: string,
        level: 'info' | 'warn' | 'error',
        message: string
    ): Promise<void> {
        const timestamp = new Date().toISOString();
        try {
            // Lax jsonpath clamps the slice's start to the first entry on a shorter log (Postgres 16, suite DB).
            await prisma.$executeRaw`
                UPDATE "DiscoveryBatch"
                SET logs = jsonb_path_query_array(
                    coalesce(logs, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
                        'timestamp', ${timestamp}::text, 'level', ${level}::text, 'message', ${message}::text)),
                    ${`$[last-${this.MAX_LOG_ENTRIES - 1} to last]`}::jsonpath)
                WHERE id = ${batchId}`;
        } catch (error) {
            logger.error('Failed to add batch log:', error);
        }
    }

    async info(batchId: string, message: string): Promise<void> {
        return this.addLog(batchId, 'info', message);
    }

    async warn(batchId: string, message: string): Promise<void> {
        return this.addLog(batchId, 'warn', message);
    }

    async error(batchId: string, message: string): Promise<void> {
        return this.addLog(batchId, 'error', message);
    }
}

export const discoveryBatchLogger = new DiscoveryBatchLogger();
