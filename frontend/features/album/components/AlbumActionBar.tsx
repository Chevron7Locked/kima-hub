import { ListPlus, Trash2 } from "lucide-react";
import { MediaActionBar, MediaActionButton, MediaDownloadButton } from "@/components/ui/MediaActionBar";
import { useSourcePlay } from "@/hooks/useSourcePlay";
import { queueSource } from "@/lib/queue-source";
import type { Album, AlbumSource } from "../types";

interface AlbumActionBarProps {
    album: Album;
    source: AlbumSource;
    onPlayAll: () => void;
    onShuffle: () => void;
    /** Absent for someone who may not start downloads: no download button then. */
    onDownloadAlbum?: () => void;
    onAddToPlaylist: () => void;
    /** Absent unless the viewer may delete this library album: no delete button then. */
    onDelete?: () => void;
    isPendingDownload: boolean;
}

export function AlbumActionBar({
    album,
    source,
    onPlayAll,
    onShuffle,
    onDownloadAlbum,
    onAddToPlaylist,
    onDelete,
    isPendingDownload,
}: AlbumActionBarProps) {
    // Current only while the loaded queue came from this album's play button, not whenever one of its songs is loaded.
    const play = useSourcePlay(queueSource.album(album.id), onPlayAll, "play all");
    const isOwned = album.owned !== undefined ? album.owned : source === "library";
    const showDownload = !isOwned && (album.mbid || album.rgMbid) && onDownloadAlbum;

    return (
        <MediaActionBar
            showPlay={isOwned}
            showPause={play.showPause}
            playLabel={play.label}
            onPlayPause={play.onPress}
            onShuffle={onShuffle}
        >
            {isOwned && (
                <MediaActionButton
                    icon={<ListPlus className="w-5 h-5" />}
                    label="add to playlist"
                    onClick={onAddToPlaylist}
                />
            )}

            {isOwned && onDelete && (
                <MediaActionButton
                    icon={<Trash2 className="w-5 h-5" />}
                    label="delete album"
                    onClick={onDelete}
                />
            )}

            {showDownload && (
                <MediaDownloadButton label="download" pending={isPendingDownload} onClick={onDownloadAlbum} />
            )}
        </MediaActionBar>
    );
}
