import { describe, expect, it } from "vitest";
import {
  pickAssignedShard,
  pickAssignedSleepShard,
  resolveShardAssignmentPolicy,
} from "./shard-assignment.js";

describe("shard assignment policy", () => {
  const base = { ARGO_SHARD: "i", ARGO_SHARDS: "i,k,n,p,s" };

  it("is unset without ARGO_SHARD and hashes across every shard by default", () => {
    expect(resolveShardAssignmentPolicy({})).toBeUndefined();
    expect(pickAssignedShard("bot:bot-1", undefined, "user-1")).toBeUndefined();
    expect(pickAssignedSleepShard("computer-1", undefined, "user-1")).toBeUndefined();
    const policy = resolveShardAssignmentPolicy(base)!;
    expect(policy.assignShards).toEqual(["i", "k", "n", "p", "s"]);
    const picked = new Set(
      Array.from({ length: 500 }, (_, i) => pickAssignedShard(`bot:bot-${i}`, policy, "user-1")),
    );
    expect(picked).toEqual(new Set(["i", "k", "n", "p", "s"]));
    expect(pickAssignedShard("bot:bot-1", policy, "user-1")).toBe(
      pickAssignedShard("bot:bot-1", policy, "user-2"),
    );
  });

  it("excludes the scout shard and shards outside ARGO_ASSIGN_SHARDS", () => {
    const policy = resolveShardAssignmentPolicy({
      ...base,
      ARGO_ASSIGN_SHARDS: "k,i,s,unknown",
      ARGO_SCOUT_SHARD: "s",
    })!;
    // Pool keeps ARGO_SHARDS order; the scout shard stays out even when listed.
    expect(policy.assignShards).toEqual(["i", "k"]);
    for (let i = 0; i < 500; i++) {
      expect(["i", "k"]).toContain(pickAssignedShard(`bot:bot-${i}`, policy, "user-1"));
      expect(["i", "k"]).toContain(pickAssignedSleepShard(`computer-${i}`, policy, "user-1"));
    }
  });

  it("falls back to every non-scout shard when ARGO_ASSIGN_SHARDS has no usable entry", () => {
    const policy = resolveShardAssignmentPolicy({
      ...base,
      ARGO_ASSIGN_SHARDS: "s,unknown",
      ARGO_SCOUT_SHARD: "s",
    })!;
    expect(policy.assignShards).toEqual(["i", "k", "n", "p"]);
  });

  it("ignores a scout or pinned shard that is not in ARGO_SHARDS", () => {
    const policy = resolveShardAssignmentPolicy({
      ...base,
      ARGO_SCOUT_SHARD: "unknown",
      ARGO_PINNED_SHARD: "unknown",
      ARGO_PINNED_SHARD_USER_IDS: "user-1",
    })!;
    expect(policy.scoutShard).toBeUndefined();
    expect(policy.pinnedShard).toBeUndefined();
    expect(policy.assignShards).toEqual(["i", "k", "n", "p", "s"]);
  });

  it("pins listed users to the pinned shard for new and sleep assignment", () => {
    const policy = resolveShardAssignmentPolicy({
      ...base,
      ARGO_ASSIGN_SHARDS: "k,n,p",
      ARGO_SCOUT_SHARD: "s",
      ARGO_PINNED_SHARD: "i",
      ARGO_PINNED_SHARD_USER_IDS: " user-owner , user-other ",
    })!;
    for (let i = 0; i < 100; i++) {
      expect(pickAssignedShard(`bot:bot-${i}`, policy, "user-owner")).toBe("i");
      expect(pickAssignedSleepShard(`computer-${i}`, policy, "user-owner")).toBe("i");
      expect(["k", "n", "p"]).toContain(pickAssignedShard(`bot:bot-${i}`, policy, "user-1"));
    }
    // The pin needs both settings; user ids alone pin nobody.
    const unpinned = resolveShardAssignmentPolicy({
      ...base,
      ARGO_PINNED_SHARD_USER_IDS: "user-owner",
    })!;
    expect(unpinned.pinnedUserIds).toEqual([]);
  });
});
