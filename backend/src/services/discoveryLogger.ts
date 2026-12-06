import * as fs from "fs";
import { logger } from "../utils/logger";
import * as path from "path";

const KEEP_LOGS = 20;

/** Writes one log file per Discover generation; starting one leaves only the newest `KEEP_LOGS`. */
class DiscoveryLogger {
    private logDir: string;
    private currentLogFile: string | null = null;
    private currentStream: fs.WriteStream | null = null;

    constructor() {
        this.logDir = process.env.NODE_ENV === "production"
            ? "/app/logs/discovery"
            : path.join(process.cwd(), "data", "logs", "discovery");
    }

    start(userId: string): string {
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }

        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const filename = `discovery-${timestamp}.log`;
        this.currentLogFile = path.join(this.logDir, filename);

        this.currentStream = fs.createWriteStream(this.currentLogFile, { flags: "a" });
        this.pruneOldLogs(filename);

        this.write("═".repeat(60));
        this.write(`DISCOVERY WEEKLY GENERATION LOG`);
        this.write(`Started: ${new Date().toISOString()}`);
        this.write(`User ID: ${userId}`);
        this.write("═".repeat(60));
        this.write("");

        return this.currentLogFile;
    }

    write(message: string, indent: number = 0): void {
        const prefix = "  ".repeat(indent);
        const timestamp = new Date().toISOString().split("T")[1].split(".")[0];
        const line = `[${timestamp}] ${prefix}${message}`;

        if (this.currentStream) {
            this.currentStream.write(line + "\n");
        }

        logger.debug(message);
    }

    section(title: string): void {
        this.write("");
        this.write("─".repeat(50));
        this.write(`> ${title}`);
        this.write("─".repeat(50));
    }

    success(message: string, indent: number = 0): void {
        this.write(`✓ ${message}`, indent);
    }

    error(message: string, indent: number = 0): void {
        this.write(`✗ ${message}`, indent);
    }

    warn(message: string, indent: number = 0): void {
        this.write(`[WARN] ${message}`, indent);
    }

    info(message: string, indent: number = 0): void {
        this.write(`ℹ ${message}`, indent);
    }

    table(data: Record<string, any>, indent: number = 1): void {
        for (const [key, value] of Object.entries(data)) {
            this.write(`${key}: ${value}`, indent);
        }
    }

    list(items: string[], indent: number = 1): void {
        for (const item of items) {
            this.write(`• ${item}`, indent);
        }
    }

    end(success: boolean, summary?: string): void {
        this.write("");
        this.write("═".repeat(60));
        this.write(`GENERATION ${success ? "COMPLETED" : "FAILED"}`);
        if (summary) {
            this.write(summary);
        }
        this.write(`Ended: ${new Date().toISOString()}`);
        this.write("═".repeat(60));

        if (this.currentStream) {
            this.currentStream.end();
            this.currentStream = null;
        }
    }

    /** Leaves the newest `KEEP_LOGS` logs, `current` among them. A log that cannot be removed is skipped. */
    private pruneOldLogs(current: string): void {
        let names: string[];
        try {
            names = fs.readdirSync(this.logDir).filter((f) => f.startsWith("discovery-") && f.endsWith(".log"));
        } catch (err: any) {
            logger.warn(`[Discovery] Could not list old generation logs: ${err?.message}`);
            return;
        }
        // Names carry their start time, so the newest sort last.
        const others = names.filter((f) => f !== current).sort();
        const old = others.slice(0, Math.max(0, others.length - (KEEP_LOGS - 1)));
        for (const name of old) {
            try {
                fs.unlinkSync(path.join(this.logDir, name));
            } catch (err: any) {
                logger.warn(`[Discovery] Could not remove old generation log ${name}: ${err?.message}`);
            }
        }
    }
}

export const discoveryLogger = new DiscoveryLogger();
