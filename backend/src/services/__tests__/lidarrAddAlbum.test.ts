/**
 * addAlbum: Discover adds only under an artist it tagged, only the exact MBID,
 * only without files; a library request untags the artist; an untagged artist Kima's records show is Discover's gets
 * its tag back first (the caller supplies that check; the removal module tests it); every request
 * accepts any edition; a search that grabs nothing is explained from Lidarr's
 * release list; a Lidarr outage is reported as one, never as "not found".
 */

import { AcquisitionErrorType, lidarrService } from "../lidarr";
import { UNREACHABLE_CODES } from "../../lib/soulseek/errors";
import { sourcePauseController } from "../sourcePauseController";
import { NOT_LIDARR } from "../lidarrClient";
import { AxiosError } from "axios";

// Lidarr's module never imports the removal module (which imports it): the caller hands the tag check in.
const ensureTag = jest.fn();

const TAG = 22;
const ARTIST_MBID = "artist-mbid";

const artist = (tags: number[]) => ({ id: 5, artistName: "Interpol", foreignArtistId: ARTIST_MBID, tags });
const album = (foreignAlbumId: string, title: string, trackFileCount = 0) => ({
    id: 7, artistId: 5, title, foreignAlbumId, monitored: false, releases: [{ id: 1 }], statistics: { trackFileCount },
});

let catalog: ReturnType<typeof album>[];
let searchMessage: string;
let releases: { rejections: string[] }[];
const client = { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() };
const service = lidarrService as any;

beforeEach(() => {
    jest.restoreAllMocks();
    Object.values(client).forEach((fn) => fn.mockReset());
    searchMessage = "Album search completed. 1 reports downloaded.";
    releases = [];
    client.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/api/v1/album?artistId=")) return { data: catalog };
        if (url === "/api/v1/album/7") return { data: catalog[0] };
        if (url.startsWith("/api/v1/command/")) return { data: { status: "completed", message: searchMessage } };
        if (url === "/api/v1/release") return { data: releases };
        if (url === "/api/v1/tag") return { data: [{ label: "lidify-discovery", id: TAG }] };
        if (url === "/api/v1/artist/5") return { data: artist([TAG]) };
        return { data: [] };
    });
    client.put.mockImplementation(async (_url: string, body: unknown) => ({ data: body }));
    client.post.mockResolvedValue({ data: { id: 1 } });
    jest.spyOn(service, "ensureInitialized").mockResolvedValue(undefined);
    service.enabled = true;
    service.client = client;
    ensureTag.mockReset().mockResolvedValue("not Discover's");
});

const refusedKey = () =>
    Object.assign(new AxiosError("The address answered 401: check the Lidarr API key", NOT_LIDARR), { keyRefused: true });

const untagged = () => client.put.mock.calls.some(([url, body]) => url === "/api/v1/artist/5" && body.tags.length === 0);

const addForDiscover = (rgMbid: string, title: string) =>
    lidarrService.addAlbum(rgMbid, "Interpol", title, "/music", ARTIST_MBID, { restoreTag: ensureTag });

it("leaves an artist the user already had in Lidarr alone", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([])]);
    catalog = [album("rg-asked", "Antics")];

    expect(await addForDiscover("rg-asked", "Antics")).toBeNull();
    expect(ensureTag).toHaveBeenCalledWith(expect.objectContaining({ id: 5 }), TAG);
    expect(client.put).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
});

it("adds under an artist whose Discover tag an earlier cleanup took off, once the tag is back", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([])]);
    ensureTag.mockResolvedValue("tagged");
    catalog = [album("rg-asked", "Antics")];

    expect(await addForDiscover("rg-asked", "Antics")).not.toBeNull();
});

it("does not add when Lidarr will not take the tag back", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([])]);
    ensureTag.mockResolvedValue("refused");
    catalog = [album("rg-asked", "Antics")];

    expect(await addForDiscover("rg-asked", "Antics")).toBeNull();
    expect(client.post).not.toHaveBeenCalled();
});

it("throws a refused API key from the tag changers instead of answering false", async () => {
    client.get.mockRejectedValue(refusedKey());

    await expect(lidarrService.addTagsToArtist(5, [TAG])).rejects.toMatchObject({ keyRefused: true });
    await expect(lidarrService.removeTagsFromArtist(5, [TAG])).rejects.toMatchObject({ keyRefused: true });
    expect(client.put).not.toHaveBeenCalled();
});

it("does not fetch another edition when the asked MBID is missing", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([TAG])]);
    catalog = [album("rg-live", "Antics (Live)")];

    await expect(addForDiscover("rg-asked", "Antics")).rejects.toMatchObject({
        type: AcquisitionErrorType.ALBUM_NOT_FOUND,
    });
    expect(client.put).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
});

it("does not take over an album that already has files", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([TAG])]);
    catalog = [album("rg-asked", "Antics", 11)];

    expect(await addForDiscover("rg-asked", "Antics")).toBeNull();
    expect(client.put).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
});

it("monitors and searches for the album it asked for", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([TAG])]);
    catalog = [album("rg-asked", "Antics")];

    expect(await addForDiscover("rg-asked", "Antics")).not.toBeNull();
    expect(client.post).toHaveBeenCalledWith("/api/v1/command", expect.objectContaining({ name: "AlbumSearch" }));
});

it("lets Lidarr import whichever edition the download matches", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([TAG])]);
    catalog = [album("rg-asked", "Antics")];

    await addForDiscover("rg-asked", "Antics");

    expect(client.put).toHaveBeenCalledWith(
        "/api/v1/album/7",
        expect.objectContaining({ monitored: true, anyReleaseOk: true })
    );
});

it("takes the Discover tag off an artist the user asks for an album by", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([TAG])]);
    catalog = [album("rg-asked", "Antics")];

    await lidarrService.addAlbum("rg-asked", "Interpol", "Antics", "/music", ARTIST_MBID);

    expect(untagged()).toBe(true);
});

it("leaves the Discover tag on for Discover's own requests", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([TAG])]);
    catalog = [album("rg-asked", "Antics")];

    await addForDiscover("rg-asked", "Antics");

    expect(untagged()).toBe(false);
});

it("adds the artist again on the Lidarr saved since another request began adding it", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([]);
    catalog = [album("rg-asked", "Antics")];
    let finishOld!: (added: unknown) => void;
    const adds = jest.spyOn(service, "addArtistWith")
        .mockImplementationOnce(() => new Promise((resolve) => (finishOld = resolve)))
        .mockResolvedValueOnce(artist([]));
    jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(false);
    const added = async (calls: number) => {
        for (let i = 0; i < 50 && adds.mock.calls.length < calls; i++) await new Promise((r) => setImmediate(r));
    };

    const before = lidarrService.addAlbum("rg-asked", "Interpol", "Antics", "/music", ARTIST_MBID);
    await added(1);
    // A settings save: the next request reads a new client.
    const saved = { ...client };
    service.client = saved;
    const after = lidarrService.addAlbum("rg-asked", "Interpol", "Antics", "/music", ARTIST_MBID);
    const both = Promise.allSettled([before, after]);
    await added(2);
    finishOld(artist([]));
    await both;

    expect(adds.mock.calls.map(([used]) => used)).toEqual([client, saved]);
});

it("reports an album Lidarr holds in full as owned without searching", async () => {
    jest.spyOn(service, "getArtistList").mockResolvedValue([artist([])]);
    catalog = [{ ...album("rg-asked", "Antics", 11), statistics: { trackFileCount: 11, percentOfTracks: 100 } as any }];

    const owned = await lidarrService.addAlbum("rg-asked", "Interpol", "Antics", "/music", ARTIST_MBID).catch((e) => e);
    expect(owned).toMatchObject({ type: AcquisitionErrorType.ALREADY_OWNED });
    expect(owned.lidarrAlbumId).toBeUndefined();
    expect(client.post).not.toHaveBeenCalled();
});

describe("a search that grabs nothing", () => {
    const addForLibrary = () => lidarrService.addAlbum("rg-asked", "Interpol", "Antics", "/music", ARTIST_MBID);

    beforeEach(() => {
        jest.spyOn(service, "getArtistList").mockResolvedValue([artist([])]);
        catalog = [album("rg-asked", "Antics")];
    });

    it("treats ten grabs as a started download", async () => {
        searchMessage = "Album search completed. 10 reports downloaded.";

        expect(await addForLibrary()).not.toBeNull();
        expect(client.get).not.toHaveBeenCalledWith("/api/v1/release", expect.anything());
    });

    it("searches once before explaining why nothing was grabbed", async () => {
        searchMessage = "Album search completed. 0 reports downloaded.";

        await expect(addForLibrary()).rejects.toMatchObject({ type: AcquisitionErrorType.NO_RELEASES_AVAILABLE });
        const searches = client.post.mock.calls.filter(([, body]) => body?.name === "AlbumSearch");
        expect(searches).toHaveLength(1);
    });

    it("treats existing-files rejections as availability, not ownership", async () => {
        searchMessage = "Album search completed. 0 reports downloaded.";
        releases = [
            { rejections: ["Existing files meets cutoff: FLAC"] },
            { rejections: ["Existing files on disk is of equal or higher preference: FLAC"] },
        ];

        // Owned means percentOfTracks (checked above), not Lidarr refusing a
        // release because of files belonging to OTHER albums (bundle rejections).
        await expect(addForLibrary()).rejects.toMatchObject({ type: AcquisitionErrorType.NO_RELEASES_AVAILABLE });
    });

    it("names the top rejection reasons when nothing was approved", async () => {
        searchMessage = "Album search completed. 0 reports downloaded.";
        releases = [
            { rejections: ["Existing files meets cutoff: FLAC"] },
            { rejections: ["Release is not in the wanted quality profile"] },
            { rejections: ["Release is not in the wanted quality profile"] },
        ];

        await expect(addForLibrary()).rejects.toMatchObject({
            type: AcquisitionErrorType.NO_RELEASES_AVAILABLE,
            message: expect.stringContaining("3 found, none approved: Release is not in the wanted quality profile (2)"),
        });
    });

    it("reports a dropped connection as Lidarr being unavailable", async () => {
        client.post.mockRejectedValue(Object.assign(new Error("socket hang up"), { isAxiosError: true }));

        await expect(addForLibrary()).rejects.toMatchObject({ type: AcquisitionErrorType.LIDARR_UNAVAILABLE });
    });

    it("says what it is waiting for when Lidarr is paused, in the pause's own words", async () => {
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
        jest.spyOn(sourcePauseController, "getPause").mockResolvedValue({
            source: "lidarr", until: new Date(), code: "LIDARR_UNHEALTHY", message: "Lidarr did not answer: timeout",
        });

        await expect(addForLibrary()).rejects.toMatchObject({
            type: AcquisitionErrorType.LIDARR_UNAVAILABLE,
            message: "Lidarr is paused: Lidarr did not answer: timeout",
        });
    });

    it("still says Lidarr is paused when the pause's reason cannot be read", async () => {
        jest.spyOn(sourcePauseController, "isPaused").mockResolvedValue(true);
        const read = jest.spyOn(sourcePauseController, "getPause").mockRejectedValue(new Error("db down"));

        await expect(addForLibrary()).rejects.toMatchObject({ message: "Lidarr is paused" });
        expect(read).toHaveBeenCalledWith("lidarr");
    });

    it.each(UNREACHABLE_CODES)("says Lidarr could not be reached after %s", async (code) => {
        client.post.mockRejectedValue(Object.assign(new Error("x"), { isAxiosError: true, code }));

        await expect(addForLibrary()).rejects.toMatchObject({
            type: AcquisitionErrorType.LIDARR_UNAVAILABLE,
            message: "Lidarr unavailable (could not be reached)",
        });
    });

    it("says only that Lidarr is unavailable when the fault has no known cause", async () => {
        client.post.mockRejectedValue(Object.assign(new Error("socket hang up"), { isAxiosError: true }));

        await expect(addForLibrary()).rejects.toMatchObject({ message: "Lidarr unavailable" });
    });

    it("says Lidarr's database is locked when it is", async () => {
        client.post.mockRejectedValue(new Error("SQLite error: database is locked"));

        await expect(addForLibrary()).rejects.toMatchObject({ message: "Lidarr unavailable (its database is locked)" });
    });

    it("keeps the address's own words when it answered but is not Lidarr's, still as Lidarr being unavailable", async () => {
        client.post.mockRejectedValue(new AxiosError("The address answered 502, but not as Lidarr", NOT_LIDARR));

        await expect(addForLibrary()).rejects.toMatchObject({
            type: AcquisitionErrorType.LIDARR_UNAVAILABLE,
            isRecoverable: true,
            message: "Lidarr unavailable: The address answered 502, but not as Lidarr",
        });
    });

    it("says Lidarr refused the API key when the address answered 401, and that waiting does not help", async () => {
        client.post.mockRejectedValue(refusedKey());

        await expect(addForLibrary()).rejects.toMatchObject({
            type: AcquisitionErrorType.LIDARR_KEY_REFUSED,
            isRecoverable: false,
            message: "Lidarr refused the API key",
            lidarrAlbumId: 7,
        });
    });

    it("fails by the refused API key when the tag change of a library request is the ask it refuses", async () => {
        jest.spyOn(service, "getArtistList").mockResolvedValue([artist([TAG])]);
        catalog = [album("rg-asked", "Antics")];
        client.put.mockImplementation(async (url: string, body: { tags: number[] }) => {
            if (url === "/api/v1/artist/5" && body.tags.length === 0) throw refusedKey();
            return { data: body };
        });

        await expect(addForLibrary()).rejects.toMatchObject({ type: AcquisitionErrorType.LIDARR_KEY_REFUSED });
        expect(client.post).not.toHaveBeenCalled();
    });

    it("names the album it took when the search then finds nothing, or Lidarr drops out", async () => {
        searchMessage = "Album search completed. 0 reports downloaded.";
        await expect(addForLibrary()).rejects.toMatchObject({
            type: AcquisitionErrorType.NO_RELEASES_AVAILABLE, lidarrAlbumId: 7,
        });

        client.post.mockRejectedValue(Object.assign(new Error("socket hang up"), { isAxiosError: true }));
        await expect(addForLibrary()).rejects.toMatchObject({
            type: AcquisitionErrorType.LIDARR_UNAVAILABLE, lidarrAlbumId: 7,
        });
    });

    it("names the album it took on an error it passes through", async () => {
        client.post.mockRejectedValue(Object.assign(new Error("Bad request"), { isAxiosError: true, response: { status: 400 } }));

        await expect(addForLibrary()).rejects.toMatchObject({ message: "Bad request", lidarrAlbumId: 7 });
    });

    it("passes a Lidarr 400 through unchanged", async () => {
        client.post.mockRejectedValue(Object.assign(new Error("Bad request"), { isAxiosError: true, response: { status: 400 } }));

        await expect(addForLibrary()).rejects.toThrow("Bad request");
    });
});

it("counts an artist it has just started monitoring, not the cached list from before", async () => {
    const unmonitored = { ...artist([TAG]), monitored: false };
    service.artistCache = null;
    client.get.mockImplementation(async (url: string) => {
        if (url === "/api/v1/artist") return { data: [{ ...unmonitored }] };
        if (url.startsWith("/api/v1/album?artistId=")) return { data: catalog };
        if (url === "/api/v1/album/7") return { data: catalog[0] };
        if (url.startsWith("/api/v1/command/")) return { data: { status: "completed", message: searchMessage } };
        if (url === "/api/v1/tag") return { data: [{ label: "lidify-discovery", id: TAG }] };
        return { data: [] };
    });
    client.put.mockImplementation(async (url: string, body: any) => {
        if (url === "/api/v1/artist/5") unmonitored.monitored = body.monitored;
        return { data: body };
    });
    catalog = [album("rg-asked", "Antics")];
    expect(await lidarrService.monitoredArtistCount()).toBe(0);

    await addForDiscover("rg-asked", "Antics");

    expect(await lidarrService.monitoredArtistCount()).toBe(1);
});
