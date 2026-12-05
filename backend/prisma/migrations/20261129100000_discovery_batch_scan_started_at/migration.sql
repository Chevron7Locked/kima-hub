-- When a Discover batch first moved to scanning: its scan retry and scan timeout count from here. A batch with none
-- is timed from its creation.
ALTER TABLE "DiscoveryBatch" ADD COLUMN "scanStartedAt" TIMESTAMP(3);
