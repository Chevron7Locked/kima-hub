-- A manual Soulseek download is keyed by the peer file it fetches (`soulseek:<hash of username and path>`), so two
-- requests for one file at once make one job. Jobs made before this have no key and are left as they are.
CREATE UNIQUE INDEX "DownloadJob_active_peer_file_key"
    ON "DownloadJob" ("userId", "targetMbid")
    WHERE status IN ('pending', 'processing') AND type = 'soulseek-search' AND "targetMbid" IS NOT NULL;
