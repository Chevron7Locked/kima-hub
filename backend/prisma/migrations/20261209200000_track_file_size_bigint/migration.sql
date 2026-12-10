-- A song file can pass 2 GiB (a long hi-res WAV or DSF); a 32-bit size refused it, so it was never filed.
ALTER TABLE "Track" ALTER COLUMN "fileSize" SET DATA TYPE BIGINT;
