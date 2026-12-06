/**
 * `unmonitorAlbum` answers true once Lidarr is not watching the album, which includes an album Lidarr no longer has.
 * Lidarr 3.1.6.5079 answers that unmonitor with a 500 and the album read with a 404 (recording `monitor-missing-album`,
 * 2026-12-05); an album still there is album 308 of `stalled-then-cancelled`. The album is told only on a 2xx list
 * holding it unmonitored, and gone only on a 500 then a 404, both Lidarr's. A reverse proxy with no route to Lidarr
 * (Traefik, nginx, Caddy, recorded in `lidarr-replies`) leaves the release owed. `monitorAlbum` logs a watch whose
 * reply does not list the album as watched. Real settings row.
 */
import { lidarrService } from "../lidarr";
import { logger } from "../../utils/logger";
import { useLidarr, useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import {
    DELETED_ALBUM,
    deletedAlbumReplies,
    loadScenario,
    startLidarrReplay,
    type Exchange,
    type LidarrReplay,
} from "../../__tests__/helpers/lidarrReplay";
import { LIDARRS, PROXIES, startRecordedAddress } from "../../__tests__/helpers/lidarrAddresses";

const STILL_THERE = 308;
let lidarr: LidarrReplay | undefined;

const point = async (scenario: string) => {
    lidarr = await startLidarrReplay(loadScenario(scenario));
    await useLidarr(lidarr.url);
    return lidarr;
};
const asked = () => lidarr!.asked.map((a) => `${a.method} ${a.path}`);

beforeEach(() => {
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
    jest.restoreAllMocks();
    await lidarr?.close();
    lidarr = undefined;
});

afterAll(useNoLidarr);

it("answers true for an album Lidarr no longer has, whose unmonitor Lidarr answers 500", async () => {
    await point("monitor-missing-album");

    expect(await lidarrService.unmonitorAlbum(DELETED_ALBUM)).toBe(true);
    expect(asked()).toEqual(["PUT /api/v1/album/monitor", `GET /api/v1/album/${DELETED_ALBUM}`]);
});

it("answers false when Lidarr refuses the unmonitor of an album it still has", async () => {
    (await point("stalled-then-cancelled")).refuse("PUT", "/api/v1/album/monitor");

    expect(await lidarrService.unmonitorAlbum(STILL_THERE)).toBe(false);
    expect(asked()).toEqual(["PUT /api/v1/album/monitor", `GET /api/v1/album/${STILL_THERE}`]);
});

it("answers false when Lidarr refuses the unmonitor and the album read fails too", async () => {
    const replay = await point("stalled-then-cancelled");
    replay.refuse("PUT", "/api/v1/album/monitor");
    replay.refuse("GET", `/api/v1/album/${STILL_THERE}`);

    expect(await lidarrService.unmonitorAlbum(STILL_THERE)).toBe(false);
    expect(asked()).toEqual(["PUT /api/v1/album/monitor", `GET /api/v1/album/${STILL_THERE}`]);
});

it("answers true when Lidarr takes the unmonitor, reading nothing more", async () => {
    await point("stalled-then-cancelled");

    expect(await lidarrService.unmonitorAlbum(STILL_THERE)).toBe(true);
    expect(asked()).toEqual(["PUT /api/v1/album/monitor"]);
});

it("answers false without reading the album when Lidarr cannot be reached, since no read could tell", async () => {
    const replay = await point("stalled-then-cancelled");
    await replay.close();
    lidarr = undefined;
    const read = jest.spyOn(lidarrService, "getAlbum");

    expect(await lidarrService.unmonitorAlbum(STILL_THERE)).toBe(false);
    expect(read).not.toHaveBeenCalled();
});

// Lidarr 3.1.6.5079's 202 to the request for album 308, with the body a test changes (a request it was recorded for
// is answered as recorded).
const unmonitorReply = (change: Partial<Exchange>, monitored = false): Exchange => {
    const recorded = loadScenario("album-let-go").exchanges.find((e) => e.method === "PUT")!;
    return { ...recorded, request: { albumIds: [STILL_THERE], monitored }, ...change };
};
const listing = (...entries: object[]) => entries;

describe("what counts as told", () => {
    it("is Lidarr's 202 list holding the album unmonitored", async () => {
        const replay = await point("stalled-then-cancelled");
        replay.answerFrom([unmonitorReply({ response: listing({ id: STILL_THERE, monitored: false }) })]);

        expect(await lidarrService.unmonitorAlbum(STILL_THERE)).toBe(true);
    });

    it.each([
        ["still monitored", listing({ id: STILL_THERE, monitored: true })],
        ["another album's", listing({ id: STILL_THERE + 1, monitored: false })],
        ["empty", listing()],
        ["not a list", { id: STILL_THERE, monitored: false }],
        ["no body", null],
    ])("is not a 2xx whose body is %s, and the unmonitor is logged", async (_name, response) => {
        const replay = await point("stalled-then-cancelled");
        replay.answerFrom([unmonitorReply({ response })]);

        expect(await lidarrService.unmonitorAlbum(STILL_THERE)).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Could not unmonitor album ${STILL_THERE}`));
        expect(asked()).toEqual(["PUT /api/v1/album/monitor"]);
    });
});

describe("what counts as gone", () => {
    it.each([400, 404, 409, 503])("is not a Lidarr JSON %i to the unmonitor, even with the album read 404", async (status) => {
        const replay = await point("monitor-missing-album");
        replay.answerFrom(deletedAlbumReplies().map((e) => (e.method === "PUT" ? { ...e, status } : e)));

        expect(await lidarrService.unmonitorAlbum(DELETED_ALBUM)).toBe(false);
        expect(asked()).toEqual(["PUT /api/v1/album/monitor"]);
    });
});

describe("a recorded address", () => {
    const requests = (a: { asked: { method: string; path: string }[] }) => a.asked.map((r) => `${r.method} ${r.path}`);

    it.each(LIDARRS)("%s lets go of the album it does not have: its 500, then its 404", async (who) => {
        const address = await startRecordedAddress(who);
        try {
            await useLidarr(address.url);
            expect(await lidarrService.unmonitorAlbum(DELETED_ALBUM)).toBe(true);
            expect(requests(address)).toEqual(["PUT /api/v1/album/monitor", `GET /api/v1/album/${DELETED_ALBUM}`]);
        } finally {
            await address.close();
        }
    });

    it.each(PROXIES)("%s, with no route to Lidarr, keeps the release owed and reads no album", async (who) => {
        const address = await startRecordedAddress(who);
        try {
            await useLidarr(address.url);
            expect(await lidarrService.unmonitorAlbum(DELETED_ALBUM)).toBe(false);
            expect(requests(address)).toEqual(["PUT /api/v1/album/monitor"]);
        } finally {
            await address.close();
        }
    });
});

describe("monitorAlbum", () => {
    it("logs a watch whose reply does not list the album watched, and throws nothing", async () => {
        const replay = await point("stalled-then-cancelled");
        replay.answerFrom([unmonitorReply({ response: listing({ id: STILL_THERE, monitored: false }) }, true)]);

        await expect(lidarrService.monitorAlbum(STILL_THERE)).resolves.toBeUndefined();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Could not watch album ${STILL_THERE} again`));
    });

    it("sends the watch quietly when Lidarr lists the album watched", async () => {
        const replay = await point("stalled-then-cancelled");
        replay.answerFrom([unmonitorReply({ response: listing({ id: STILL_THERE, monitored: true }) }, true)]);

        await lidarrService.monitorAlbum(STILL_THERE);
        expect(logger.warn).not.toHaveBeenCalled();
    });
});
