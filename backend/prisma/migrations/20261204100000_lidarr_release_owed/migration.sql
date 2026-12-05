-- A Lidarr queue download or album Kima asked Lidarr to let go of, with no download job left to owe it, that Lidarr
-- could not be told about. The stuck-work check retries it until Lidarr lets go.
CREATE TABLE "LidarrReleaseOwed" (
    "id" TEXT NOT NULL,
    "lidarrRef" TEXT,
    "lidarrAlbumId" INTEGER,
    "mbids" TEXT[],
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LidarrReleaseOwed_pkey" PRIMARY KEY ("id")
);
