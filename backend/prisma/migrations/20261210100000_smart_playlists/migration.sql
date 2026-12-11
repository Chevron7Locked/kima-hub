-- Smart playlists: a saved rule tree evaluated over the library on read. Owner-only, additive:
-- no existing table changes and no existing user data is touched.
CREATE TYPE "SmartPlaylistSortField" AS ENUM ('RANDOM', 'TITLE', 'ARTIST', 'ALBUM', 'YEAR', 'DATE_ADDED', 'PLAY_COUNT', 'LAST_PLAYED', 'DURATION');

CREATE TYPE "SmartPlaylistSortDir" AS ENUM ('ASC', 'DESC');

-- CreateTable
CREATE TABLE "SmartPlaylist" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "rules" JSONB NOT NULL,
    "sortField" "SmartPlaylistSortField" NOT NULL,
    "sortDir" "SmartPlaylistSortDir" NOT NULL,
    "limit" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SmartPlaylist_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SmartPlaylist_userId_idx" ON "SmartPlaylist"("userId");

-- AddForeignKey
ALTER TABLE "SmartPlaylist" ADD CONSTRAINT "SmartPlaylist_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
