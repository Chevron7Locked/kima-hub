/**
 * What Kima's Lidarr module makes of a reply that is not Lidarr's. Lidarr's own 404 means the album or queue item is
 * gone (`getAlbum` answers null, `removeQueueItem` counts it done); a reverse proxy's 404 or empty 200 says nothing
 * about Lidarr, so it is a fault with no `response`: `getAlbum` throws, `removeQueueItem` reports failure, and the
 * outage listeners hear of it. Addresses answer as recorded (Lidarr 2.14.5.4836 and 3.1.6.5079; Traefik, nginx and
 * Caddy with no route to Lidarr), on the real test database.
 */

import { lidarrService } from "../lidarr";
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
});

describe.each(PROXIES)("%s", (who) => {
    let proxy: RecordedAddress;
    beforeAll(async () => {
        proxy = await startRecordedAddress(who);
        await useLidarr(proxy.url);
    });
    afterAll(() => proxy.close());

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
