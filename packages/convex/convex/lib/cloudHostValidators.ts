/**
 * Validators for a cloud host's readiness, its laptop's report, and a
 * session's live mirror (contracts/cloudHostReport.ts, localMirror.ts). A
 * leaf: schema.ts, the heartbeat (users.ts) and cloud.ts all import it, and
 * it imports nothing of theirs.
 */
import { v } from "convex/values";
import { CLOUD_HOST_ACTIONS, CLOUD_HOST_SIZES, CLOUD_PLACEMENT_STEPS, LOCAL_MIRROR_MODES, LOCAL_MIRROR_STATUSES, SYNC_SKIP_REASONS } from "@codecast/shared/contracts";

// A cloud host's own readiness (its heartbeat) and its managing laptop's report
// (AWS state, cost, images, held logins, last action): contracts/cloudHostReport.ts.
export const hostReadinessValidator = v.object({
  mirror: v.optional(v.object({ complete: v.boolean(), files: v.number(), applied_at: v.optional(v.string()), host_edited: v.array(v.string()) })),
  tools: v.optional(v.object({ ok: v.number(), installed: v.number(), missing: v.array(v.object({ tool: v.string(), referenced_by: v.optional(v.string()) })), at: v.optional(v.string()) })),
  setup: v.optional(v.object({
    ok: v.boolean(), applied_at: v.optional(v.string()), step: v.optional(v.string()), error: v.optional(v.string()), at: v.optional(v.string()),
    packages: v.optional(v.array(v.string())), services: v.optional(v.array(v.string())), commands: v.optional(v.number()),
  })),
  logins: v.optional(v.array(v.string())),
  cast_version: v.optional(v.string()),
  run_ends_at: v.optional(v.number()),
  at: v.number(),
});
export const cloudHostReportValidator = v.object({
  managed_by: v.string(),
  instance_id: v.string(),
  name: v.optional(v.string()),
  provider: v.union(v.literal("aws"), v.literal("scaleway-mac"), v.literal("codecast"), v.literal("namespace")),
  region: v.optional(v.string()),
  instance_type: v.optional(v.string()),
  state: v.union(v.literal("running"), v.literal("stopped"), v.literal("pending"), v.literal("stopping"), v.literal("missing"), v.literal("unknown")),
  hourly_usd: v.optional(v.number()),
  disk_monthly_usd: v.optional(v.number()),
  disk_gib: v.optional(v.number()),
  idle_stop_minutes: v.optional(v.number()),
  max_run_minutes: v.optional(v.number()),
  images: v.array(v.object({ id: v.string(), name: v.string(), created: v.string() })),
  logins_held: v.array(v.object({ id: v.string(), reason: v.string() })),
  last_action: v.optional(v.object({
    action: v.union(...CLOUD_HOST_ACTIONS.map((a) => v.literal(a))),
    status: v.union(v.literal("running"), v.literal("ok"), v.literal("failed")),
    detail: v.optional(v.string()),
    at: v.number(),
  })),
  autoscaled: v.optional(v.boolean()),
  at: v.number(),
});

/** What the laptops say of a cloud host, on its device row. */
export const cloudHostFields = {
  cloud_host: v.optional(cloudHostReportValidator),
  // Every laptop that ever reported on this host (cloud_host.managed_by is only the last one): which of them can prepare it (cloudPlacement.managesHost).
  cloud_host_reporters: v.optional(v.array(v.string())),
};

// Autoscale set on a template host (contracts/cloudHostReport.ts CloudAutoscale).
export const cloudAutoscaleValidator = v.object({
  enabled: v.boolean(),
  max_extra: v.number(),
  size: v.union(...CLOUD_HOST_SIZES.map((s) => v.literal(s.type))),
  at: v.number(),
});

/** A template machine's word on its pool: what it may add, and the last machine the server had added and how that went (lib/poolGrowth.ts). */
export const poolGrowthFields = {
  cloud_autoscale: v.optional(cloudAutoscaleValidator),
  pool_growth: v.optional(v.object({ status: v.union(v.literal("running"), v.literal("ok"), v.literal("failed")), at: v.number(), detail: v.optional(v.string()) })),
};

/** The fields a mirroring laptop reports (reportLocalMirror) and the row stores beside status and time. */
export const localMirrorFields = {
  path: v.optional(v.string()),
  mode: v.optional(v.union(...LOCAL_MIRROR_MODES.map((m) => v.literal(m)))),
  last_sha: v.optional(v.string()),
  last_landed_at: v.optional(v.number()),
  changed: v.optional(v.number()),
  to_laptop: v.optional(v.number()),
  to_host: v.optional(v.number()),
  files: v.optional(v.array(v.string())),
  conflicts: v.optional(v.array(v.string())),
  skipped: v.optional(v.array(v.object({
    path: v.string(),
    reason: v.union(...SYNC_SKIP_REASONS.map((r) => v.literal(r))),
    bytes: v.optional(v.number()),
    side: v.union(v.literal("laptop"), v.literal("cloud")),
  }))),
  skipped_count: v.optional(v.number()),
  error: v.optional(v.string()),
};
export const localMirrorValidator = v.object({
  device_id: v.string(),
  status: v.union(...LOCAL_MIRROR_STATUSES.map((s) => v.literal(s))),
  ...localMirrorFields,
  at: v.number(),
});

// Where a cloud placement stands (contracts/cloudPlacementProgress.ts),
// written by the preparing laptop's child onto the conversation.
export const cloudPlacementStepValidator = v.union(...CLOUD_PLACEMENT_STEPS.map((s) => v.literal(s)));
export const cloudPlacementProgressValidator = v.object({
  token: v.string(),
  host_id: v.string(),
  host_device_id: v.optional(v.string()),
  moved_from: v.optional(v.object({ host_id: v.string(), host_device_id: v.optional(v.string()), why: v.string() })),
  steps: v.array(v.object({ step: cloudPlacementStepValidator, at: v.number() })),
  started_at: v.number(),
  lines: v.array(v.string()),
  failed_at: v.optional(v.number()),
  no_room: v.optional(v.object({
    why: v.string(),
    need: v.optional(v.string()),
    changes: v.optional(v.boolean()),
    rooms: v.array(v.object({ host_id: v.string(), host_device_id: v.optional(v.string()), free_gb: v.optional(v.number()) })),
  })),
  placed_at: v.optional(v.number()),
  at: v.number(),
});
