/**
 * What Kima's Lidarr module makes of a reply that is not Lidarr's. Lidarr's own 404 means the album or queue item is
 * gone (`getAlbum` answers null, `removeQueueItem` counts it done); a reverse proxy's 404 or empty 200 says nothing
 * about Lidarr, so it is a fault with no `response`: `getAlbum` throws, `removeQueueItem` reports failure, and the
 * outage listeners hear of it. Addresses answer as recorded (Lidarr 2.14.5.4836 and 3.1.6.5079; Traefik, nginx and
 * Caddy with no route to Lidarr), on the real test database.
 */

import { AcquisitionErrorType, lidarrService } from "../lidarr";
import { encryptField } from "../../utils/encryption";
import { useLidarr, useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";
import { expectLog } from "../../__tests__/helpers/expectedLogs";
import { LIDARRS, PROXIES, recordedReply, startRecordedAddress, type RecordedAddress } from "../../__tests__/helpers/lidarrAddresses";

const MISSING = 2147480000;

afterAll(async () => {
    await useNoLidarr();
    await closeEngineConnections();
});

describe.each(LIDARRS)("%s", (who) => {
    let lidarr: RecordedAddress;
    beforeAll(async () => {
        lidarr = await startRecordedAddress(who);
        await useLidarr(lidarr.url);
    });
    afterAll(() => lidarr.close());

    it("has no album it is asked for that it does not have: getAlbum answers null", async () => {
        expect(await lidarrService.getAlbum(MISSING)).toBeNull();
    });

    it("has no artist it does not have: getArtistById answers null", async () => {
        expect(await lidarrService.getArtistById(MISSING)).toBeNull();
    });

    it("counts a queue item it does not have as removed", async () => {
        expect(await lidarrService.removeQueueItem({ id: MISSING }, { blocklist: false, skipRedownload: false })).toBe(true);
    });

    it("does not read a wrong API key as an album it does not have, and tells the outage listeners", async () => {
        await useLidarr(lidarr.url, { lidarrApiKey: encryptField("wrong") });
        const heard = jest.fn();
        const stop = lidarrService.onOutage(heard);
        try {
            await expect(lidarrService.getAlbum(MISSING)).rejects.toThrow("The address answered 401: check the Lidarr API key");
        } finally {
            stop();
            await useLidarr(lidarr.url);
        }

        expect(heard).toHaveBeenCalled();
    });

    describe("with a wrong API key, for a download's start and its search check", () => {
        const REFUSED = { type: AcquisitionErrorType.LIDARR_KEY_REFUSED, message: "Lidarr refused the API key" };
        // Runs `ask` on the wrong key; whether the outage listeners heard of it.
        async function withWrongKey(ask: () => Promise<unknown>): Promise<{ error: unknown; heard: boolean }> {
            await useLidarr(lidarr.url, { lidarrApiKey: encryptField("wrong") });
            const heard = jest.fn();
            const stop = lidarrService.onOutage(heard);
            try {
                const error = await ask().then(() => undefined, (e) => e);
                return { error, heard: heard.mock.calls.length > 0 };
            } finally {
                stop();
                await useLidarr(lidarr.url);
            }
        }

        it("fails addAlbum as a refused key, and tells no outage listener", async () => {
            const { error, heard } = await withWrongKey(() =>
                lidarrService.addAlbum("mbid", "Brad Sucks", "Out of It", "/music", "artist-mbid")
            );

            expect(error).toMatchObject(REFUSED);
            expect(heard).toBe(false);
        });

        it("fails the search-status check as a refused key, and tells no outage listener", async () => {
            const { error, heard } = await withWrongKey(() => lidarrService.searchStatus(1));

            expect(error).toMatchObject(REFUSED);
            expect(heard).toBe(false);
        });

        it("fails a Discover add as a refused key when the artist list came from the cache and the tag read is refused", async () => {
            const artist = { id: 3, artistName: "Brad Sucks", foreignArtistId: "artist-mbid", tags: [] };
            const cached = jest.spyOn(lidarrService as any, "getArtistList").mockResolvedValue([artist]);
            try {
                const { error, heard } = await withWrongKey(() =>
                    lidarrService.addAlbum("mbid", "Brad Sucks", "Out of It", "/music", "artist-mbid", {
                        restoreTag: async () => "not Discover's",
                    })
                );

                expect(error).toMatchObject(REFUSED);
                expect(heard).toBe(false);
            } finally {
                cached.mockRestore();
            }
        });

        it("keeps the scope off a timer an outage listener sets, which then asks as any other call", async () => {
            await useLidarr("http://127.0.0.1:1");
            let heard = 0;
            let laterAsk!: Promise<{ before: number; after: number }>;
            const stop = lidarrService.onOutage(() => {
                heard++;
                laterAsk ??= new Promise((resolve) =>
                    setTimeout(async () => {
                        await useLidarr(lidarr.url, { lidarrApiKey: encryptField("wrong") });
                        const before = heard;
                        await lidarrService.getAlbum(MISSING).catch(() => undefined);
                        resolve({ before, after: heard });
                    }, 0)
                );
            });
            try {
                await lidarrService.searchStatus(1).catch(() => undefined);
                await lidarrService.addAlbum("mbid", "Brad Sucks", "Out of It", "/music", "artist-mbid").catch(() => undefined);
                const { before, after } = await laterAsk;
                expect(after).toBeGreaterThan(before);
            } finally {
                stop();
                await useLidarr(lidarr.url);
            }
        });

        it("fails the finish of a search as a refused key, and tells no outage listener", async () => {
            const nothing = { commandId: 1, status: "completed", message: "Album search completed. 0 reports downloaded." };
            const { error, heard } = await withWrongKey(() => lidarrService.finishSearch(nothing, 5, "Out of It", false));

            expect(error).toMatchObject(REFUSED);
            expect(heard).toBe(false);
        });
    });
});

describe.each(PROXIES)("%s", (who) => {
    let proxy: RecordedAddress;
    beforeAll(async () => {
        proxy = await startRecordedAddress(who);
        await useLidarr(proxy.url);
    });
    afterAll(() => proxy.close());

    it("still holds a start as an outage, and tells the outage listeners", async () => {
        const heard = jest.fn();
        const stop = lidarrService.onOutage(heard);
        try {
            await expect(lidarrService.addAlbum("mbid", "Brad Sucks", "Out of It", "/music", "artist-mbid")).rejects.toMatchObject({
                type: AcquisitionErrorType.LIDARR_UNAVAILABLE,
            });
        } finally {
            stop();
        }

        expect(heard).toHaveBeenCalled();
    });

    it("does not make getAlbum answer null: the album is not known to be gone", async () => {
        const status = recordedReply(who, "GET", `/api/v1/album/${MISSING}`)!.status;

        await expect(lidarrService.getAlbum(MISSING)).rejects.toThrow(`The address answered ${status}, but not as Lidarr`);
    });

    it("does not make getArtistById answer null", async () => {
        await expect(lidarrService.getArtistById(MISSING)).rejects.toThrow("but not as Lidarr");
    });

    it("does not count a queue item as removed, and does not log the reply", async () => {
        const logged = expectLog("error");
        const status = recordedReply(who, "DELETE", `/api/v1/queue/${MISSING}`)!.status;

        expect(await lidarrService.removeQueueItem({ id: MISSING }, { blocklist: false, skipRedownload: false })).toBe(false);
        expect(logged).toHaveBeenCalledWith(expect.any(String), `The address answered ${status}, but not as Lidarr`);
    });

    it("tells the outage listeners, as an address that did not answer", async () => {
        const heard = jest.fn();
        const stop = lidarrService.onOutage(heard);
        try {
            await lidarrService.getAlbum(MISSING).catch(() => undefined);
        } finally {
            stop();
        }

        expect(heard).toHaveBeenCalled();
    });
});
