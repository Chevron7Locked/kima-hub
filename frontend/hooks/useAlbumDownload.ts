/**
 * The one album download, for the album and artist pages. It asks by release-group MBID, else the release's,
 * refuses an album with neither, skips one already pending, shows it pending as "artist - title", and names
 * the reason when the request fails.
 */
import { useCallback } from "react";
import { api } from "@/lib/api";
import { notify } from "@/lib/notify";
import { isMbid } from "@/lib/mbid";
import { useDownloadContext } from "@/lib/download-context";

interface DownloadableAlbum {
    title: string;
    mbid?: string;
    rgMbid?: string;
}

export function useAlbumDownload() {
    const { addPendingDownload, isPendingByMbid } = useDownloadContext();

    return useCallback(
        async (album: DownloadableAlbum, artistName: string) => {
            const mbid = [album.rgMbid, album.mbid].find(isMbid);
            if (!mbid) {
                notify.error("can't download this album", { message: "it has no musicbrainz id." });
                return;
            }

            if (isPendingByMbid(mbid)) return;

            try {
                addPendingDownload("album", `${artistName} - ${album.title}`, mbid);
                await api.downloadAlbum(artistName, album.title, mbid);
            } catch (error: unknown) {
                console.error("Failed to download album:", error);
                notify.error("failed to download album", {
                    message: error instanceof Error ? error.message : undefined,
                });
            }
        },
        [addPendingDownload, isPendingByMbid],
    );
}
