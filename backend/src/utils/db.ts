import { PrismaClient, Prisma } from "@prisma/client";
import { logger } from "./logger";

// Configure connection pool for production use
// Default: connection_limit = num_cpus * 2 + 1
// We explicitly set it for predictable behavior under load
const parsedLimit = parseInt(process.env.DATABASE_POOL_SIZE || "20", 10);
const parsedTimeout = parseInt(process.env.DATABASE_POOL_TIMEOUT || "30", 10);
/** The most connections the client keeps in its pool. */
export const connectionLimit = parsedLimit >= 1 ? parsedLimit : 20;
const poolTimeout = parsedTimeout >= 1 ? parsedTimeout : 30;

export const prisma = new PrismaClient({
    log:
        (
            process.env.NODE_ENV === "development" &&
            process.env.LOG_QUERIES === "true"
        ) ?
            ["query", "error", "warn"]
        :   ["error", "warn"],
    datasources: {
        db: {
            url:
                process.env.DATABASE_URL ?
                    `${process.env.DATABASE_URL}${process.env.DATABASE_URL.includes("?") ? "&" : "?"}connection_limit=${connectionLimit}&pool_timeout=${poolTimeout}`
                :   undefined,
        },
    },
});

// A song's or podcast episode's size is a bigint (a file can pass 2 GiB), which JSON refuses; any row sent or cached
// whole writes it as a number, exact to 8 PiB. Prisma's documented answer; code that reads the size converts it itself.
declare global {
    interface BigInt {
        toJSON(): number;
    }
}
BigInt.prototype.toJSON = function (this: bigint) {
    return Number(this);
};

// Log pool configuration on startup
logger.info(
    `Database connection pool configured: limit=${connectionLimit}, timeout=${poolTimeout}s`,
);

export { Prisma };
