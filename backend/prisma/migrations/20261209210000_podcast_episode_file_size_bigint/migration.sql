-- A downloaded episode can pass 2 GiB (a long video show), and a feed can list any size; a 32-bit size refused both.
ALTER TABLE "PodcastEpisode" ALTER COLUMN "fileSize" SET DATA TYPE BIGINT;
