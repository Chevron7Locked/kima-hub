/**
 * The streaming module's cache eviction runs every six hours for as long as the server runs, and never keeps a
 * process alive by itself: the server is kept up by what it serves. A process that made the module and has nothing
 * else to do exits, so a test file that streams a song does not keep Jest running.
 */
import { spawnSync } from "child_process";
import os from "os";
import path from "path";

it("a process that made the streaming service and has nothing else to do exits", () => {
    const backend = path.join(__dirname, "../../..");
    const cache = path.join(os.tmpdir(), `kima-stream-exit-${process.pid}`);
    const script = `require("./src/services/audioStreaming").getAudioStreamingService(${JSON.stringify(cache)}, 1); console.log("made")`;
    const run = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
        cwd: backend,
        encoding: "utf8",
        timeout: 30_000,
        killSignal: "SIGKILL",
        env: { ...process.env, LOG_LEVEL: "error" },
    });
    expect(run.stdout).toContain("made");
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
}, 45_000);
