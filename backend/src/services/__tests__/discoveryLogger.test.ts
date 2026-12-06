/** Each generation's log is a new file, and starting one leaves only the newest 20 behind. */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

let root: string;
let logDir: string;

function loadLogger() {
    let mod: typeof import("../discoveryLogger") | undefined;
    jest.isolateModules(() => {
        mod = require("../discoveryLogger");
    });
    return mod!.discoveryLogger;
}

/** The log stream opens its file asynchronously. */
async function opened(file: string): Promise<void> {
    for (let i = 0; i < 200 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
}

function oldLog(n: number): string {
    const name = `discovery-2020-01-${String(n).padStart(2, "0")}T00-00-00-000Z.log`;
    fs.writeFileSync(path.join(logDir, name), "old");
    return name;
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "discovery-logs-"));
    logDir = path.join(root, "data", "logs", "discovery");
    fs.mkdirSync(logDir, { recursive: true });
    jest.spyOn(process, "cwd").mockReturnValue(root);
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

it("keeps the newest 20 logs, the new one among them, when a generation starts", async () => {
    const names = Array.from({ length: 25 }, (_, i) => oldLog(i + 1));
    fs.writeFileSync(path.join(logDir, "notes.txt"), "not a log");

    const logger = loadLogger();
    const file = logger.start("user-1");
    logger.end(true);
    await opened(file);

    const left = fs.readdirSync(logDir).sort();
    expect(left).toContain(path.basename(file));
    expect(left).toContain("notes.txt");
    expect(left.filter((f) => f.startsWith("discovery-"))).toEqual(
        [...names.slice(-19), path.basename(file)].sort(),
    );
});

it("still starts the log when an old one cannot be removed", async () => {
    // A directory with a log's name: removing it as a file throws.
    fs.mkdirSync(path.join(logDir, "discovery-2019-01-01T00-00-00-000Z.log"));
    Array.from({ length: 20 }, (_, i) => oldLog(i + 1));

    const logger = loadLogger();
    const file = logger.start("user-1");
    logger.end(true);
    await opened(file);

    expect(fs.existsSync(file)).toBe(true);
});
