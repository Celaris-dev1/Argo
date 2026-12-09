ALTER TABLE "computers" ADD COLUMN "shard" TEXT, ADD COLUMN "hostEpoch" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "computers_shard_state_idx" ON "computers" ("shard", "state");
