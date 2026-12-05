-- The queued generation that made a Discover week: a rerun of that generation finds its week instead of making
-- another. Weeks made before it have none.
ALTER TABLE "DiscoveryBatch" ADD COLUMN "generationId" TEXT;

CREATE UNIQUE INDEX "DiscoveryBatch_generationId_key" ON "DiscoveryBatch"("generationId");
