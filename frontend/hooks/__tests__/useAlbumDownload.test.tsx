/** One album download for the album and artist pages: MBID pick, refusal, pending check, request, failure note. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const addPendingDownload = vi.fn();
const isPendingByMbid = vi.fn(() => false);
const downloadAlbumApi = vi.fn();
const notifyError = vi.fn();

vi.mock("@/lib/download-context", () => ({
    useDownloadContext: () => ({ addPendingDownload, isPendingByMbid }),
}));
vi.mock("@/lib/api", () => ({
    api: { downloadAlbum: (...args: unknown[]) => downloadAlbumApi(...args) },
}));
vi.mock("@/lib/notify", () => ({ notify: { error: (...args: unknown[]) => notifyError(...args) } }));

import { useAlbumDownload } from "@/hooks/useAlbumDownload";

const MBID = "11111111-2222-3333-4444-555555555555";
const RG_MBID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const dom = mountHost();
let downloadAlbum: ReturnType<typeof useAlbumDownload>;
function Probe() {
    const seen = useAlbumDownload();
    useEffect(() => {
        downloadAlbum = seen;
    }, [seen]);
    return null;
}

beforeEach(async () => {
    vi.clearAllMocks();
    isPendingByMbid.mockReturnValue(false);
    downloadAlbumApi.mockResolvedValue(undefined);
    await act(async () => dom.root.render(<Probe />));
});

describe("useAlbumDownload", () => {
    it("asks for the release group first, labelled artist - title", async () => {
        await downloadAlbum({ title: "Album", mbid: MBID, rgMbid: RG_MBID }, "Artist");
        expect(addPendingDownload).toHaveBeenCalledWith("album", "Artist - Album", RG_MBID);
        expect(downloadAlbumApi).toHaveBeenCalledWith("Artist", "Album", RG_MBID);
    });

    it("falls back to the release mbid when the group's is not one", async () => {
        await downloadAlbum({ title: "Album", mbid: MBID, rgMbid: "not-an-mbid" }, "Artist");
        expect(downloadAlbumApi).toHaveBeenCalledWith("Artist", "Album", MBID);
    });

    it("refuses an album with no musicbrainz id", async () => {
        await downloadAlbum({ title: "Album" }, "Artist");
        expect(notifyError).toHaveBeenCalledWith("can't download this album", { message: "it has no musicbrainz id." });
        expect(downloadAlbumApi).not.toHaveBeenCalled();
    });

    it("does nothing for an album already pending", async () => {
        isPendingByMbid.mockReturnValue(true);
        await downloadAlbum({ title: "Album", mbid: MBID }, "Artist");
        expect(addPendingDownload).not.toHaveBeenCalled();
        expect(downloadAlbumApi).not.toHaveBeenCalled();
    });

    it("says why a start failed", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        downloadAlbumApi.mockRejectedValue(new Error("lidarr is not set up"));
        await downloadAlbum({ title: "Album", mbid: MBID }, "Artist");
        expect(notifyError).toHaveBeenCalledWith("failed to download album", { message: "lidarr is not set up" });
    });
});
