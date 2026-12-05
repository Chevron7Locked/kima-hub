/**
 * Whether Kima has anywhere to download an album from, read strictly: a settings read that fails is an error, not
 * "nothing set up", so a caller that refuses on the answer never refuses for a database blip. Soulseek's own
 * `isAvailable`, for callers that carry on without it, stays lenient.
 */
import * as systemSettings from "../../utils/systemSettings";
import { acquisitionService } from "../acquisitionService";
import { soulseekService } from "../soulseek";

const SOURCE_ENV = ["SLSKD_URL", "SOULSEEK_USERNAME", "SOULSEEK_PASSWORD"] as const;
const savedEnv = SOURCE_ENV.map((name) => process.env[name]);
const settingsAre = (settings: Record<string, unknown> | null) =>
    jest.spyOn(systemSettings, "getSystemSettings").mockResolvedValue(settings as never);

beforeEach(() => SOURCE_ENV.forEach((name) => delete process.env[name]));
afterEach(() => jest.restoreAllMocks());
afterAll(() => SOURCE_ENV.forEach((name, i) => {
    if (savedEnv[i] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[i];
}));

it.each([
    ["Lidarr is set up", { lidarrEnabled: true, lidarrUrl: "http://lidarr:8686", lidarrApiKey: "key" }],
    ["slskd is set up", { soulseekMode: "slskd", slskdUrl: "http://slskd:5030" }],
    ["Kima's own Soulseek client has an account", { soulseekUsername: "me", soulseekPassword: "pw" }],
])("has a download source when %s", async (_case, settings) => {
    settingsAre(settings);
    expect(await acquisitionService.hasDownloadSource()).toBe(true);
});

it.each([
    ["nothing is set up", {}],
    ["Lidarr is set up but turned off", { lidarrEnabled: false, lidarrUrl: "http://lidarr:8686", lidarrApiKey: "key" }],
    ["Soulseek is turned off", { soulseekEnabled: false, soulseekMode: "slskd", slskdUrl: "http://slskd:5030" }],
])("has none when %s", async (_case, settings) => {
    settingsAre(settings);
    expect(await acquisitionService.hasDownloadSource()).toBe(false);
});

it("has a download source when slskd is set up only in the environment", async () => {
    process.env.SLSKD_URL = "http://slskd:5030";
    settingsAre(null);
    expect(await acquisitionService.hasDownloadSource()).toBe(true);
});

it("lets a settings read that failed through, rather than answer that nothing is set up", async () => {
    jest.spyOn(systemSettings, "getSystemSettings").mockRejectedValue(new Error("Can't reach database server"));
    await expect(acquisitionService.hasDownloadSource()).rejects.toThrow("Can't reach database server");
});

it("lets a failed second read through too, as Soulseek's own settings read finds it", async () => {
    jest.spyOn(systemSettings, "getSystemSettings")
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new Error("Can't reach database server"));
    await expect(acquisitionService.hasDownloadSource()).rejects.toThrow("Can't reach database server");
});

it("Soulseek's isAvailable still counts a failed settings read as not set up", async () => {
    jest.spyOn(systemSettings, "getSystemSettings").mockRejectedValue(new Error("Can't reach database server"));
    expect(await soulseekService.isAvailable()).toBe(false);
});
