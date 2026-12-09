import { Radio, Trash2 } from "lucide-react";
import { MediaActionBar, MediaActionButton, MediaDownloadButton } from "@/components/ui/MediaActionBar";
import { useSourcePlay } from "@/hooks/useSourcePlay";
import { queueSource } from "@/lib/queue-source";
import type { Album, ArtistSource } from "../types";

interface ArtistActionBarProps {
    artistId: string;
    albums: Album[];
    source: ArtistSource | null;
    onPlayAll: () => void;
    onShuffle: () => void;
    /** Absent for someone who may not start downloads: no download button then. */
    onDownloadAll?: () => void;
    onStartRadio: () => void;
    /** Absent unless the viewer may delete this library artist: no delete button then. */
    onDelete?: () => void;
    isPendingDownload: boolean;
}

export function ArtistActionBar({
    artistId,
    albums,
    source,
    onPlayAll,
    onShuffle,
    onDownloadAll,
    onStartRadio,
    onDelete,
    isPendingDownload,
}: ArtistActionBarProps) {
    // Current only while the loaded queue came from this artist's play button, by id: two artists can share a name.
    const play = useSourcePlay(queueSource.artist(artistId), onPlayAll, "play all");
    const availableAlbums = albums.filter(
        (album) => album.availability !== "unavailable"
    );
    const hasAlbumsToDownload = source === "discovery" || availableAlbums.length > 0;
    const showRadio = source === "library";
    // A MusicBrainz-only page, or one with no owned album, has nothing to play, so no play or shuffle.
    const hasOwnedAlbums = albums.some((album) => album.owned);

    return (
        <MediaActionBar
            showPlay={hasOwnedAlbums}
            showPause={play.showPause}
            playLabel={play.label}
            onPlayPause={play.onPress}
            onShuffle={onShuffle}
        >
            {showRadio && (
                <MediaActionButton
                    icon={<Radio className="w-5 h-5" />}
                    label="start artist radio"
                    onClick={onStartRadio}
                />
            )}

            {onDelete && (
                <MediaActionButton
                    icon={<Trash2 className="w-5 h-5" />}
                    label="delete artist"
                    onClick={onDelete}
                />
            )}

            {onDownloadAll && hasAlbumsToDownload && (
                <MediaDownloadButton label="download all" pending={isPendingDownload} onClick={onDownloadAll} />
            )}
        </MediaActionBar>
    );
}
