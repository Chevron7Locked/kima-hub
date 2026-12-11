-- A smart playlist's limit may now hold null, which means no cap: every matching song is in the
-- result. Rows written before keep their resolved number and behave as before.
ALTER TABLE "SmartPlaylist" ALTER COLUMN "limit" DROP NOT NULL;
