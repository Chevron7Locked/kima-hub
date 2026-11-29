/**
 * Songs an import knows no album for are looked up in MusicBrainz once per artist and title: a playlist holding the
 * same song twice asks once and files both copies under the album found. MusicBrainz is stood in for; the preview
 * is asked for through the matching part's interface, with Lidarr configured (the lookup is only made for it). An album
 * with no MusicBrainz id can only download through Soulseek, so without it the album is marked not downloadable.
 */
const mockSearchRecording = jest.fn();
jest.mock("../musicbrainz", () => {
    const actual = jest.requireActual("../musicbrainz");
    return {
        ...actual,
        musicBrainzService: {
            ...actual.musicBrainzService,
            searchRecording: (...a: unknown[]) => mockSearchRecording(...a),
            getReleaseGroup: async () => ({ kind: "absent", evidence: {} }),
        },
    };
});

import { previewOfTracklist } from "../playlistImport/matching";
import { chosenAlbums } from "../playlistImport";
import { tracklistOf } from "../../__tests__/helpers/tracklist";
import { useLidarr, useNoLidarr } from "../../__tests__/helpers/lidarrSettings";
import { soulseekService } from "../soulseek";
import { closeEngineConnections } from "../../__tests__/helpers/engineConnections";

const ARTIST = "zz-unknown-albums-artist";

/** Whether Soulseek counts as set up. Its settings are not written: that would start a real slskd connection. */
const useSoulseek = (on: boolean) => jest.spyOn(soulseekService, "isAvailable").mockResolvedValue(on);

beforeAll(() => useLidarr("http://lidarr.invalid"));
beforeEach(() => useSoulseek(true));
afterAll(async () => {
    await useNoLidarr();
    await closeEngineConnections();
});
beforeEach(() => mockSearchRecording.mockReset());

const listed = (spotifyId: string, title: string) => ({ spotifyId, title, artist: ARTIST });

it("asks MusicBrainz once per artist and title, and files every copy under the album found", async () => {
    mockSearchRecording.mockImplementation(async ({ title }: { title: string }) => ({
        kind: "answered",
        value: { albumName: `${title} album`, albumMbid: `${title}-rg`, artistMbid: null },
        evidence: {},
    }));

    const preview = await previewOfTracklist(tracklistOf([listed("a", "Sunflower"), listed("b", "Sunflower"), listed("c", "Laser Beam")]));

    expect(mockSearchRecording).toHaveBeenCalledTimes(2);
    const filed = preview.albumsToDownload.map((album) => [album.albumName, album.albumMbid, album.tracksNeeded.map((t) => t.spotifyId)]);
    expect(filed).toEqual([
        ["Sunflower album", "Sunflower-rg", ["a", "b"]],
        ["Laser Beam album", "Laser Beam-rg", ["c"]],
    ]);
});

it("keeps every copy of a song MusicBrainz does not know together, with no album id", async () => {
    mockSearchRecording.mockResolvedValue({ kind: "absent", evidence: {} });

    const preview = await previewOfTracklist(tracklistOf([listed("a", "Nowhere"), listed("b", "Nowhere")]));

    expect(preview.albumsToDownload).toHaveLength(1);
    expect(preview.albumsToDownload[0]).toMatchObject({ albumName: "Unknown Album", albumMbid: null });
    expect(preview.albumsToDownload[0].tracksNeeded.map((t) => t.spotifyId)).toEqual(["a", "b"]);
});

it("gives each album with no album id its own id, so each can be chosen alone", async () => {
    // Without Lidarr no MusicBrainz id is looked up: the albums Soulseek alone downloads.
    await useNoLidarr();
    const preview = await previewOfTracklist(tracklistOf([
        { title: "Nowhere", artist: ARTIST, album: "First" },
        { title: "Somewhere", artist: ARTIST, album: "Second" },
    ])).finally(() => useLidarr("http://lidarr.invalid"));

    const ids = preview.albumsToDownload.map((a) => a.albumMbid || a.spotifyAlbumId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain("");
    const chosen = chosenAlbums(preview, [ids[0]]);
    expect(chosen.unknown).toEqual([]);
    expect(chosen.albums.map((a) => a.album.albumName)).toEqual([preview.albumsToDownload[0].albumName]);
});

describe("with Lidarr and no Soulseek", () => {
    beforeEach(() => useSoulseek(false));

    it("marks an album with no MusicBrainz id not downloadable, and one with an id downloadable", async () => {
        mockSearchRecording.mockImplementation(async ({ title }: { title: string }) => title === "Found"
            ? { kind: "answered", value: { albumName: "Found album", albumMbid: "found-rg", artistMbid: null }, evidence: {} }
            : { kind: "absent", evidence: {} });

        const preview = await previewOfTracklist(tracklistOf([listed("a", "Found"), listed("b", "Lost")]));

        expect(preview.albumsToDownload.map((a) => [a.albumMbid, a.downloadable])).toEqual([["found-rg", true], [null, false]]);
    });

    it("never downloads an album marked not downloadable, and does not call it unknown", async () => {
        mockSearchRecording.mockResolvedValue({ kind: "absent", evidence: {} });
        const preview = await previewOfTracklist(tracklistOf([listed("a", "Lost")]));
        const id = preview.albumsToDownload[0].spotifyAlbumId;

        expect(chosenAlbums(preview, [id])).toEqual({ albums: [], unknown: [] });
    });
});

it("marks an album with no MusicBrainz id downloadable when Soulseek is set up", async () => {
    mockSearchRecording.mockResolvedValue({ kind: "absent", evidence: {} });

    const preview = await previewOfTracklist(tracklistOf([listed("a", "Lost")]));

    expect(preview.albumsToDownload.map((a) => [a.albumMbid, a.downloadable])).toEqual([[null, true]]);
});
