-- Drops 27 indexes that are the leading columns of another index (or of the primary or unique key) on the same
-- table, and 4 Track indexes no hot query uses (only a cached `energy IS NOT NULL` findFirst reads one).
-- Track_fileModified_idx stays: the enrichment scheduler sorts by it.

DROP INDEX IF EXISTS "Album_artistId_idx";
DROP INDEX IF EXISTS "ApiKey_keyHash_idx";
DROP INDEX IF EXISTS "Artist_enrichmentStatus_idx";
DROP INDEX IF EXISTS "DiscoveryAlbum_userId_weekStartDate_idx";
DROP INDEX IF EXISTS "DownloadJob_correlationId_idx";
DROP INDEX IF EXISTS "DownloadJob_status_idx";
DROP INDEX IF EXISTS "HiddenPlaylist_userId_idx";
DROP INDEX IF EXISTS "LikedTrack_userId_idx";
DROP INDEX IF EXISTS "Notification_userId_cleared_idx";
DROP INDEX IF EXISTS "OwnedAlbum_artistId_idx";
DROP INDEX IF EXISTS "PlayAuditIgnore_userId_idx";
DROP INDEX IF EXISTS "PlaybackState_userId_idx";
DROP INDEX IF EXISTS "Playlist_userId_idx";
DROP INDEX IF EXISTS "PlaylistItem_playlistId_rank_idx";
DROP INDEX IF EXISTS "PlaylistPendingTrack_playlistId_idx";
DROP INDEX IF EXISTS "PlaylistPendingTrack_playlistId_rank_idx";
DROP INDEX IF EXISTS "Podcast_itunesId_idx";
DROP INDEX IF EXISTS "PodcastDownload_userId_idx";
DROP INDEX IF EXISTS "PodcastSubscription_userId_idx";
DROP INDEX IF EXISTS "ReleaseAcknowledgement_userId_idx";
DROP INDEX IF EXISTS "ReleaseChoice_userId_idx";
DROP INDEX IF EXISTS "SimilarArtist_fromArtistId_idx";
DROP INDEX IF EXISTS "Track_analysisStatus_idx";
DROP INDEX IF EXISTS "TranscodedFile_trackId_quality_idx";
DROP INDEX IF EXISTS "UnavailableAlbum_userId_weekStartDate_idx";
DROP INDEX IF EXISTS "UserMoodMix_userId_idx";
DROP INDEX IF EXISTS "WebhookEvent_processed_idx";
DROP INDEX IF EXISTS "Track_acousticness_idx";
DROP INDEX IF EXISTS "Track_analysisMode_idx";
DROP INDEX IF EXISTS "Track_danceability_idx";
DROP INDEX IF EXISTS "Track_energy_idx";
