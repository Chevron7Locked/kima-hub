/**
 * The release radar's count of monitored artists: counted from the artist list the module already caches for 30 s,
 * so a radar read costs no fetch of its own. Lidarr's replies are stood in for.
 */
import { lidarrService } from "../lidarr";

const client = { get: jest.fn() };
const service = lidarrService as any;
const ARTISTS = [
    { id: 1, artistName: "A", foreignArtistId: "a", monitored: true },
    { id: 2, artistName: "B", foreignArtistId: "b", monitored: false },
    { id: 3, artistName: "C", foreignArtistId: "c", monitored: true },
];

beforeEach(() => {
    jest.restoreAllMocks();
    client.get.mockReset();
    service.artistCache = null;
    jest.spyOn(service, "ensureInitialized").mockResolvedValue(undefined);
    service.enabled = true;
    service.client = client;
});

it("counts only the artists Lidarr monitors", async () => {
    client.get.mockResolvedValue({ data: ARTISTS });
    expect(await lidarrService.monitoredArtistCount()).toBe(2);
});

it("reads the cached artist list: a count after another read of the list asks Lidarr nothing more", async () => {
    client.get.mockResolvedValue({ data: ARTISTS });
    await lidarrService.getArtists();
    expect(await lidarrService.monitoredArtistCount()).toBe(2);
    expect(await lidarrService.monitoredArtistCount()).toBe(2);
    expect(client.get).toHaveBeenCalledTimes(1);
});

it("counts none when Lidarr is off, without asking it", async () => {
    service.enabled = false;
    expect(await lidarrService.monitoredArtistCount()).toBe(0);
    expect(client.get).not.toHaveBeenCalled();
});

it("counts none when Lidarr does not answer", async () => {
    client.get.mockRejectedValue(new Error("ECONNREFUSED"));
    jest.spyOn(require("../../utils/logger").logger, "error").mockImplementation(() => undefined);
    expect(await lidarrService.monitoredArtistCount()).toBe(0);
    expect(client.get).toHaveBeenCalledWith("/api/v1/artist");
});
