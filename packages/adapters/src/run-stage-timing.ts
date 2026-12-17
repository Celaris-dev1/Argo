import { getLogger } from "@argo/logging";

export type RunStage =
  | "run_created"
  | "worker_pickup"
  | "discovery_done"
  | "memory_context_done"
  | "provision_done"
  | "model_sent"
  | "first_token"
  | "final";

/**
 * Per-stage timestamps for one run attempt, logged as each stage lands so a
 * run that hangs in setup still shows where it stopped. Only the run id and
 * elapsed times are logged: no user content and no account identities.
 */
export class RunStageTimer {
  private readonly marks = new Map<RunStage, number>();
  private lastMarkAt: number;

  private readonly createdAt: Date;

  constructor(
    private readonly runId: string,
    createdAt: Date | string | undefined,
    pickupAt: number = Date.now(),
    private readonly now: () => number = Date.now,
  ) {
    const parsed = createdAt ? new Date(createdAt) : new Date(pickupAt);
    this.createdAt = Number.isFinite(parsed.getTime()) ? parsed : new Date(pickupAt);
    this.lastMarkAt = this.createdAt.getTime();
    this.mark("run_created", this.createdAt.getTime());
    this.mark("worker_pickup", pickupAt);
  }

  mark(stage: RunStage, at: number = this.now()): void {
    if (this.marks.has(stage)) return;
    this.marks.set(stage, at);
    const deltaMs = Math.max(0, at - this.lastMarkAt);
    this.lastMarkAt = Math.max(this.lastMarkAt, at);
    getLogger().info("run.stage", {
      "run.id": this.runId,
      "run.stage": stage,
      "run.stage_delta_ms": deltaMs,
      "run.elapsed_from_created_ms": Math.max(0, at - this.createdAt.getTime()),
      ...(this.marks.has("worker_pickup")
        ? {
            "run.elapsed_from_pickup_ms": Math.max(0, at - (this.marks.get("worker_pickup") ?? at)),
          }
        : {}),
    });
  }

  /** Stage elapsed times from creation, for tests and summary logs. */
  elapsedMs(): Partial<Record<RunStage, number>> {
    return Object.fromEntries(
      [...this.marks].map(([stage, at]) => [stage, Math.max(0, at - this.createdAt.getTime())]),
    );
  }
}
