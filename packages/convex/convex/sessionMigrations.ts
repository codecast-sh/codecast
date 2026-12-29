import { normalizeRemoteAddress } from "@codecast/shared/contracts/remoteUrl";
import type { ResourceOffloadIntent } from "@codecast/shared/contracts/resourceOffloadIntent";
/**
 * Bulk session migration: move MANY sessions between a local machine and a
 * cloud host in one gesture, in either direction, while they may be mid-turn.
 *
 * Why a rail of its own. The single-session move (`devices.moveToRemote` →
 * `move_to_device` → `cast remote move`) runs inline in the source daemon's
 * command loop, one multi-minute SSH transfer at a time, under the queue's
 * 5-minute command TTL, and has no cloud→local twin from the web at all. A
 * batch of twenty would block every other command on that machine for an hour
 * and lose most of itself to the TTL.
 *
 * Shape:
 *   migration_batches   one row per gesture ("these N sessions → device X")
 *   session_migrations  one row per session; the unit of progress
 *   conversations.migration  the FENCE on the row being moved
 *
 * The web calls createBatch. It validates every session, derives the
 * direction per row (to_cloud: the owner is a laptop, the target a remote
 * host; to_local: the owner is a remote host, the target a laptop), picks an
 * EXECUTOR per row — always an online LOCAL daemon, because only laptops hold
 * the host registry and SSH key: the source for to_cloud, the destination for
 * to_local — and enqueues one `migrate_sessions` command per executor. The
 * daemon starts a detached `cast migrate run <batch>` and answers at once.
 *
 * The runner then drives each row through the mutations below:
 *   beginSession   → fence the conversation (no daemon delivers; messages
 *                    queue as pending), status waiting_idle
 *   sessionFacts   → poll the agent status until the current turn ends
 *   enqueueQuiesce → `quiesce_session` at the current owner: stop its backends
 *                    so the transcript on disk is final
 *   reportSession  → transferring / switching narration
 *   finishSession  → ONE transaction: owner + project_path flip, targeted
 *                    resume on the destination, release of the old owner, and
 *                    the fence cleared — so the queued messages become the
 *                    destination's the same instant it owns the row
 *   confirmSession → done / failed once the resume command reports
 *   failSession    → clear the fence and record why (any step)
 *
 * Nothing here moves files; that is the CLI (packages/cli/src/migrate).
 */

import { policyWorkspaceOf, requireTeamPolicyAllows } from "./lib/teamPolicyGuard";
import { mutation, query, internalMutation } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { Id } from "./_generated/dataModel";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { findPullableConversation, performMoveSessionToDevice, performReassignToDevice } from "./devices";
import { claudeProfileMoveRefusal, enqueueTargetedResume } from "./sessionLaunch";
import { templateHostOf } from "./lib/templateHost";
export { templateHostOf };
import { findSharedCheckoutOccupant } from "./cloudPlacement";
import { commandAnswer, commandMasksFor } from "./daemonCommandUtils";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { resolveLabelConvIds } from "./buckets";
import { isDaemonManagedRow, listLiveManagedSessions } from "./lib/liveSessions";
import { collectMigrationCandidates, SELECTOR_LIVE_CANDIDATES, UNCHECKED_REASON } from "./lib/migrationCandidates";
export { collectMigrationCandidates };
import { runsInParentProcess, type RunsInParentFacts } from "@codecast/shared/contracts/runsInParent";
import { invalidBringPaths } from "@codecast/shared/contracts/moveRehearsal";
import {
  closedByPerson, type MigrationDirection, type MigrationStatus, IN_FLIGHT_STATUSES, TERMINAL_STATUSES, type PlannedRow, type SkippedRow, type PlanConversation, type TemplateHost, planMigration, summarizeBatch, STALE_MIGRATION_MS, isStaleMigration, DEFAULT_WAIT_FOR_IDLE_MS, MAX_WAIT_FOR_IDLE_MS, DEFAULT_CONCURRENCY, MAX_CONCURRENCY, MAX_BATCH_ROWS,
} from "./lib/sessionMigrationPlan";
import { enqueueRunner, batchRowsOf, offMachineRefusal, runnerRowsOf } from "./lib/migrationReissue";
import { machineHoldRow } from "@codecast/shared/contracts";
import { arriveRefusal, leaveRefusal, machineHold } from "./lib/machineChange";
// planMigration is the one planning rule; resourceOffload plans its offloads through it from here.
export { planMigration };

export async function getAuthenticatedUserId(ctx: { db: any }, apiToken?: string): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) return sessionUserId;
  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) return result.userId;
  }
  return null;
}

function newBatchId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 8; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `mg-${out}`;
}

// ── Batch creation ───────────────────────────────────────────────────────────

/**
 * What decides whether a subagent moves on its own. One that runs in a process
 * of its own (a `cast spawn --subagent` worker, a teammate) is a session like
 * any other, also while its machine is offline and nothing reports it live:
 * that is when it most needs to move. One inside its parent's process (a Task
 * subagent, runsInParentProcess) moves with its parent, unless a live process
 * says it has its own. A workflow step stays: its runner watches it
 * through a handle on the machine it started on, and a moved step reads as a
 * dead station. The runs are read by key from the conversations judged: a
 * step is spawned nested under its run's own session, so the parent's live runs
 * (every one, by_primary_status: a person's session that launched several points
 * at its newest alone) and its pointer name the run, and a step the runner
 * reported by its session id names it itself. An account holds thousands of
 * live runs (parked at a queue for weeks), too many to scan. Each lookup is a
 * call against Convex's 4,096 a query, so the lookups stop at a budget and a
 * session past it is `unread`: it stays where it is and says why.
 * `stays`: the machines no session may leave now, and why (leaveRefusal).
 */
export type MovabilityFacts = { live: Set<string>; stepRefs: Set<string>; runParents: Set<string>; stays: ReadonlyMap<string, string>; unread?: Set<string> };
export const MOVABILITY_CALLS = 2_000;

type SubagentFacts = { is_subagent?: boolean } & RunsInParentFacts;
const ridesParent = (c: { _id?: string } & SubagentFacts, live: ReadonlySet<string>): boolean =>
  !!c.is_subagent && runsInParentProcess(c) && !live.has(String(c._id));

export async function movabilityFacts(ctx: { db: any }, userId: Id<"users">, convs: ReadonlyArray<{ _id?: string; workflow_run_id?: string; parent_conversation_id?: string } & SubagentFacts>): Promise<MovabilityFacts> {
  const live = new Set(
    (await listLiveManagedSessions(ctx, userId)).filter((s) => s.conversation_id && isDaemonManagedRow(s)).map((s) => String(s.conversation_id)),
  );
  const runs = new Map<string, any>();
  let calls = 0;
  const byId = async (id: string | undefined) => { if (id && !runs.has(String(id))) { calls++; runs.set(String(id), await ctx.db.get(id)); } };
  const parentsRead = new Set<string>();
  const unread = new Set<string>();
  // Sessions that could move on their own first: one inside its parent's process is held whatever its run says.
  const nested = (c: { _id?: string } & SubagentFacts) => Number(ridesParent(c, live));
  for (const c of convs.filter((x: any) => !x.unchecked).sort((a, b) => nested(a) - nested(b))) {
    if (calls >= MOVABILITY_CALLS) { unread.add(String(c._id)); continue; }
    await byId(c.workflow_run_id);
    const parentId = c.parent_conversation_id ? String(c.parent_conversation_id) : null;
    if (!parentId || parentsRead.has(parentId)) continue;
    parentsRead.add(parentId);
    calls += 3;
    await byId((await ctx.db.get(parentId))?.workflow_run_id);
    for (const status of ["running", "paused"] as const) {
      for (const r of await ctx.db.query("workflow_runs").withIndex("by_primary_status", (q: any) => q.eq("primary_conversation_id", parentId).eq("status", status)).collect()) runs.set(String(r._id), r);
    }
  }
  const stepRefs = new Set<string>();
  const runParents = new Set<string>();
  for (const run of runs.values()) {
    if (!run || String(run.user_id) !== String(userId) || (run.status !== "running" && run.status !== "paused")) continue;
    if (run.primary_conversation_id) runParents.add(String(run.primary_conversation_id));
    for (const n of run.node_statuses ?? []) if (n.status === "running" && n.session_id) stepRefs.add(n.session_id);
  }
  const stays = new Map<string, string>();
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  for (const d of devices) {
    const why = leaveRefusal(machineHoldRow(d, devices));
    if (why) stays.set(d.device_id, why);
  }
  return { live, stepRefs, runParents, stays, unread };
}

/** Why a conversation cannot move on its own, or null when it can. */
export function heldReason(c: { _id: string; session_id?: string; owner_device_id?: string; parent_conversation_id?: string } & SubagentFacts, facts: MovabilityFacts): string | null {
  const id = String(c._id);
  // First, live or not: the hold stands whatever runs there.
  const stays = c.owner_device_id ? facts.stays.get(c.owner_device_id) : undefined;
  if (stays) return stays;
  // A step's session is named by its conversation short id, its session id, or (tmux runtime) only by its parent run.
  const isStep = (c.session_id && facts.stepRefs.has(c.session_id))
    || [...facts.stepRefs].some((ref) => ref.length >= 7 && id.startsWith(ref))
    || (!!c.parent_conversation_id && facts.runParents.has(String(c.parent_conversation_id)));
  if (isStep) return "a workflow step stays with its run";
  if (ridesParent(c, facts.live)) return "a subagent moves with its parent";
  if (facts.unread?.has(id)) return UNCHECKED_REASON;
  return null;
}

export async function annotateHeld<T extends { _id: string; workflow_run_id?: string; parent_conversation_id?: string; standing_role_id?: string }>(ctx: { db: any }, userId: Id<"users">, convs: T[]): Promise<Array<T & { held: string | null; template_host: TemplateHost | null }>> {
  const facts = await movabilityFacts(ctx, userId, convs);
  const hosts = new Map<string, TemplateHost | null>();
  const out: Array<T & { held: string | null; template_host: TemplateHost | null }> = [];
  for (const c of convs) {
    const role = String(c.standing_role_id ?? "");
    if (!hosts.has(role)) hosts.set(role, await templateHostOf(ctx, c));
    out.push({ ...c, held: (c as any).unchecked ?? heldReason(c as any, facts), template_host: hosts.get(role)! });
  }
  return out;
}


/**
 * A selector picks sessions by what they ARE rather than by id — the agent's
 * "move everything labeled x to the linux box". Selectors AND together; a
 * selector with nothing set matches nothing unless `all` is true.
 */
export type MigrationSelector = {
  label?: string;
  from_device_id?: string;
  /** A project path, or a substring of its last segment ("platform"). */
  project?: string;
  all?: boolean;
};

export function matchesProject(projectPath: string | undefined, project: string): boolean {
  if (!projectPath) return false;
  const needle = project.trim().replace(/\/+$/, "");
  if (!needle) return false;
  if (needle.startsWith("/")) return projectPath === needle || projectPath.startsWith(`${needle}/`);
  const segments = projectPath.split("/").filter(Boolean);
  // A worktree path (<repo>/.codecast/worktrees/<name>) is still the repo's.
  const repo = segments.includes(".codecast") ? segments[segments.indexOf(".codecast") - 1] : segments[segments.length - 1];
  const lower = needle.toLowerCase();
  return (repo ?? "").toLowerCase().includes(lower) || segments.some((seg) => seg.toLowerCase() === lower);
}

export async function resolveSelector(
  ctx: { db: any },
  userId: Id<"users">,
  devices: Array<{ device_id: string; last_seen?: number }>,
  selector: MigrationSelector,
): Promise<{ conversations: any[]; unchecked?: any[] } | { error: string }> {
  const hasTerm = !!(selector.label || selector.from_device_id || selector.project || selector.all);
  if (!hasTerm) return { conversations: [] };
  let labelIds: Set<string> | null = null;
  if (selector.label) {
    const resolved = await resolveLabelConvIds(ctx as any, userId, selector.label);
    if ("error" in resolved) return { error: resolved.error };
    labelIds = resolved.convIds;
  }
  // The label is judged by id, so it narrows the live sessions before any is read.
  const all = await collectMigrationCandidates(ctx, userId, devices, { cap: SELECTOR_LIVE_CANDIDATES, only: labelIds ?? undefined });
  return {
    // Whether these match a project, and mostly which device, is unknown, so the caller names them as left behind.
    unchecked: all.filter((c) => c.unchecked && (!selector.from_device_id || !c.owner_device_id || c.owner_device_id === selector.from_device_id)),
    conversations: all.filter((c) => !c.unchecked &&
      (!labelIds || labelIds.has(c._id.toString())) &&
      (!selector.from_device_id || c.owner_device_id === selector.from_device_id) &&
      (!selector.project || matchesProject(c.project_path, selector.project))),
  };
}

/** Exported for tests; the mutation is the thin authenticated wrapper. */
export async function performCreateBatch(
  ctx: { db: any },
  userId: Id<"users">,
  args: {
    conversation_ids?: string[];
    batch_id?: string;
    resource_offload?: ResourceOffloadIntent;
    selector?: MigrationSelector;
    to_device_id: string;
    wait_for_idle_ms?: number;
    interrupt_on_timeout?: boolean;
    /** Back from a cloud host: bring the conversation, leave the host checkout's files there. */
    leave_files?: boolean;
    concurrency?: number;
    /** Paths every row's move brings beside its checkout (a resource offload names them per session instead). */
    bring_paths?: string[];
    /** Plan only: report rows and skips, write nothing. */
    dry_run?: boolean;
    /** The CLI request's token, so a device enrolled in a team with cloud hosts off is refused a move to one. */
    api_token?: string;
  },
  now: number = Date.now(),
): Promise<{
  batch_id: string | null;
  rows: Array<PlannedRow & { migration_id: string }>;
  skipped: SkippedRow[];
  command_ids: string[];
  dry_run: boolean;
}> {
  const ids = args.conversation_ids ?? [];
  if (ids.length === 0 && !args.selector) throw new Error("Pick at least one session");
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const conversations: PlanConversation[] = [];
  const skipped: SkippedRow[] = [];
  for (const raw of ids) {
    // Any ref: a conversation id, a short id, or a session UUID (the CLI
    // takes short ids; the web sends ids).
    const conv = await findConversationByAnyRefWhere(ctx, raw, (candidate: any) =>
      candidate.user_id.toString() === userId.toString());
    if (!conv) {
      skipped.push({ conversation_id: raw, reason: "not a session you run" });
      continue;
    }
    conversations.push(conv);
  }
  if (args.selector) {
    const picked = await resolveSelector(ctx, userId, devices, args.selector);
    if ("error" in picked) throw new Error(picked.error);
    conversations.push(...picked.conversations);
    for (const c of picked.unchecked ?? []) skipped.push({ conversation_id: String(c._id), short_id: c.short_id, title: c.title, reason: c.unchecked });
  }
  // A move to a cloud host under a team policy with cloud hosts off: refused
  // for a request from an enrolled device and for any row in the team's workspace.
  if (devices.find((d: any) => d.device_id === args.to_device_id)?.is_remote) {
    await requireTeamPolicyAllows(ctx, { apiToken: args.api_token }, "cloud_hosts_disabled");
    for (const conv of conversations) {
      await requireTeamPolicyAllows(ctx, { workspace: policyWorkspaceOf("conversations", conv) }, "cloud_hosts_disabled");
    }
  }
  if (conversations.length > MAX_BATCH_ROWS) throw new Error(`At most ${MAX_BATCH_ROWS} sessions per batch (${conversations.length} matched) — narrow the selection`);
  const plan = planMigration({ conversations: await annotateHeld(ctx, userId, conversations), devices, targetDeviceId: args.to_device_id, now });
  skipped.push(...plan.skipped);
  if (plan.rows.length === 0 || args.dry_run) {
    return {
      batch_id: null,
      rows: plan.rows.map((r) => ({ ...r, migration_id: "" })),
      skipped,
      command_ids: [],
      dry_run: !!args.dry_run,
    };
  }

  const waitForIdle = Math.min(MAX_WAIT_FOR_IDLE_MS, Math.max(0, Math.round(args.wait_for_idle_ms ?? DEFAULT_WAIT_FOR_IDLE_MS)));
  const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.round(args.concurrency ?? DEFAULT_CONCURRENCY)));
  const executors = [...new Set(plan.rows.map((r) => r.executor_device_id))];
  const batchId = args.batch_id ?? newBatchId();
  await ctx.db.insert("migration_batches", {
    user_id: userId,
    batch_id: batchId,
    ...(args.resource_offload ? { resource_offload: args.resource_offload } : {}),
    to_device_id: args.to_device_id,
    created_at: now,
    updated_at: now,
    wait_for_idle_ms: waitForIdle,
    ...(args.interrupt_on_timeout === undefined ? {} : { interrupt_on_timeout: args.interrupt_on_timeout }),
    ...(args.leave_files ? { leave_files: true } : {}),
    concurrency,
    executor_device_ids: executors,
  });
  const rows: Array<PlannedRow & { migration_id: string }> = [];
  let position = 0;
  for (const r of plan.rows) {
    const bring = args.resource_offload?.selections.find((s) => s.conversation_id === r.conversation_id)?.bring ?? args.bring_paths;
    const migrationId = await ctx.db.insert("session_migrations", {
      user_id: userId,
      batch_id: batchId,
      conversation_id: r.conversation_id,
      session_id: r.session_id,
      title: r.title,
      short_id: r.short_id,
      direction: r.direction,
      from_device_id: r.from_device_id,
      to_device_id: r.to_device_id,
      executor_device_id: r.executor_device_id,
      status: "queued" as const,
      position: position++,
      attempt: 0,
      created_at: now,
      updated_at: now,
      ...(bring?.length ? { bring_paths: bring } : {}),
    });
    rows.push({ ...r, migration_id: migrationId.toString() });
  }
  const commandIds: string[] = [];
  for (const executor of executors) commandIds.push(await enqueueRunner(ctx, userId, batchId, executor, now));
  return { batch_id: batchId, rows, skipped, command_ids: commandIds, dry_run: false };
}

const selectorValidator = v.object({
  label: v.optional(v.string()),
  from_device_id: v.optional(v.string()),
  project: v.optional(v.string()),
  all: v.optional(v.boolean()),
});

export const createBatch = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_ids: v.optional(v.array(v.string())),
    selector: v.optional(selectorValidator),
    to_device_id: v.string(),
    wait_for_idle_ms: v.optional(v.number()),
    interrupt_on_timeout: v.optional(v.boolean()),
    leave_files: v.optional(v.boolean()),
    concurrency: v.optional(v.number()),
    bring_paths: v.optional(v.array(v.string())),
    dry_run: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const bad = invalidBringPaths(args.bring_paths);
    if (bad) throw new Error(bad);
    return performCreateBatch(ctx, userId, args);
  },
});

async function loadBatch(ctx: { db: any }, userId: Id<"users">, batchId: string): Promise<any | null> {
  const batch = await ctx.db
    .query("migration_batches")
    .withIndex("by_batch_id", (q: any) => q.eq("batch_id", batchId))
    .first();
  if (!batch || batch.user_id.toString() !== userId.toString()) return null;
  return batch;
}

/** Lift the fence, but only the one THIS migration put there. */
export async function clearFence(ctx: { db: any }, row: any): Promise<void> {
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv?.migration) return;
  if (conv.migration.migration_id.toString() !== row._id.toString()) return;
  await ctx.db.patch(conv._id, { migration: undefined, updated_at: Date.now() });
}

export async function performCancelBatch(ctx: { db: any }, userId: Id<"users">, batchId: string, now = Date.now()): Promise<{ cancelled: number }> {
  const batch = await loadBatch(ctx, userId, batchId);
  if (!batch) throw new Error("no such batch");
  let cancelled = 0;
  for (const row of await batchRowsOf(ctx, batchId)) {
    if (row.status !== "queued") continue;
    await ctx.db.patch(row._id, { status: "cancelled" as const, finished_at: now, updated_at: now, stage: undefined });
    cancelled++;
  }
  await ctx.db.patch(batch._id, { cancelled_at: now, updated_at: now });
  return { cancelled };
}

export const cancelBatch = mutation({
  args: { api_token: v.optional(v.string()), batch_id: v.string(), requested_at: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    if (args.requested_at !== undefined && (!Number.isFinite(args.requested_at) || args.requested_at <= 0 || args.requested_at > Date.now() + 30_000)) throw new Error("Invalid cancellation time");
    return performCancelBatch(ctx, userId, args.batch_id, args.requested_at);
  },
});

/**
 * Re-queue the failed rows of a batch and wake the executors again. Rows keep
 * their ids and attempt counts; a row whose session moved meanwhile is
 * re-validated by beginSession, not here.
 */
export async function performRetryFailed(ctx: { db: any }, userId: Id<"users">, batchId: string, now = Date.now()): Promise<{ requeued: number; command_ids: string[] }> {
  const batch = await loadBatch(ctx, userId, batchId);
  if (!batch) throw new Error("no such batch");
  if (batch.resource_offload) throw new Error("Review resource offload again before retrying this batch");
  const executors = new Set<string>();
  let requeued = 0;
  for (const row of await batchRowsOf(ctx, batchId)) {
    if (row.status !== "failed" && row.status !== "cancelled") continue;
    await ctx.db.patch(row._id, {
      status: "queued" as const, error: undefined, stage: undefined, finished_at: undefined, started_at: undefined,
      resume_command_id: undefined, updated_at: now,
    });
    executors.add(row.executor_device_id);
    requeued++;
  }
  const commandIds: string[] = [];
  if (requeued > 0) {
    await ctx.db.patch(batch._id, { cancelled_at: undefined, updated_at: now });
    for (const executor of executors) commandIds.push(await enqueueRunner(ctx, userId, batchId, executor, now));
  }
  return { requeued, command_ids: commandIds };
}

export const retryFailed = mutation({
  args: { api_token: v.optional(v.string()), batch_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performRetryFailed(ctx, userId, args.batch_id);
  },
});

// ── The runner's rail (api-token authed, one executor daemon) ────────────────

/** Everything `cast migrate run <batch>` needs: the batch and ITS rows. */
export const runnerBatch = query({
  args: { api_token: v.optional(v.string()), batch_id: v.string(), device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const batch = await loadBatch(ctx, userId, args.batch_id);
    if (!batch) return null;
    const rows = await runnerRowsOf(ctx, userId, args.batch_id, args.device_id);
    return {
      batch_id: batch.batch_id,
      to_device_id: batch.to_device_id,
      cancelled_at: batch.cancelled_at ?? null,
      wait_for_idle_ms: batch.wait_for_idle_ms,
      interrupt_on_timeout: batch.interrupt_on_timeout ?? true,
      leave_files: !!batch.leave_files,
      concurrency: batch.concurrency,
      rows: rows.map((r: any) => ({
        migration_id: r._id,
        conversation_id: r.conversation_id,
        session_id: r.session_id ?? null,
        title: r.title ?? null,
        short_id: r.short_id ?? null,
        direction: r.direction,
        from_device_id: r.from_device_id ?? null,
        to_device_id: r.to_device_id,
        status: r.status,
        attempt: r.attempt,
        position: r.position,
        source_path: r.source_path ?? null,
        destination_path: r.destination_path ?? null,
        bring_paths: r.bring_paths ?? [],
      })),
    };
  },
});

/**
 * Claim one row and fence its conversation. Returns the facts the transfer
 * needs, or a refusal (the row was cancelled, the session moved, ...).
 */
export async function performBeginSession(
  ctx: { db: any },
  userId: Id<"users">,
  args: { migration_id: Id<"session_migrations">; device_id: string },
  now = Date.now(),
): Promise<
  | { ok: false; reason: string }
  | {
      ok: true;
      conversation_id: string;
      session_id: string;
      direction: MigrationDirection;
      owner_device_id: string | null;
      owner_is_remote: boolean;
      owner_online: boolean;
      owner_label: string | null;
      to_device_id: string;
      to_label: string | null;
      project_path: string | null;
      git_root: string | null;
      git_remote_url: string | null;
      worktree_name: string | null;
      worktree_branch: string | null;
      agent_status: string | null;
      title: string | null;
    }
> {
  const row = await ctx.db.get(args.migration_id);
  if (!row || row.user_id.toString() !== userId.toString()) return { ok: false, reason: "no such migration" };
  if (row.executor_device_id !== args.device_id) return { ok: false, reason: "another machine executes this row" };
  if (row.status !== "queued") return { ok: false, reason: `row is ${row.status}` };
  const batch = await loadBatch(ctx, userId, row.batch_id);
  if (!batch) return { ok: false, reason: "no such batch" };
  if (batch.cancelled_at) {
    await ctx.db.patch(row._id, { status: "cancelled" as const, finished_at: now, updated_at: now });
    return { ok: false, reason: "batch cancelled" };
  }
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv || conv.user_id.toString() !== userId.toString()) {
    await ctx.db.patch(row._id, { status: "failed" as const, error: "the session no longer exists", finished_at: now, updated_at: now });
    return { ok: false, reason: "conversation gone" };
  }
  const fail = async (error: string) => {
    await ctx.db.patch(row._id, { status: "failed" as const, error, finished_at: now, updated_at: now });
    return { ok: false as const, reason: error };
  };
  if (conv.migration && conv.migration.migration_id.toString() !== row._id.toString()) {
    return fail(`already migrating (${conv.migration.batch_id})`);
  }
  if (conv.status === "completed" && row.direction === "to_cloud") return fail("the session has ended");
  if (conv.inbox_killed_at) return fail("the session was killed");
  if (closedByPerson(conv)) return fail("the session was closed");
  if (conv.owner_device_id === row.to_device_id) return fail("already on the destination");
  if (!conv.session_id) return fail("the session has no transcript yet");

  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const owner = conv.owner_device_id ? devices.find((d: any) => d.device_id === conv.owner_device_id) : undefined;
  const target = devices.find((d: any) => d.device_id === row.to_device_id);
  if (!target) return fail("the destination device is no longer registered");
  const profileRefusal = claudeProfileMoveRefusal(conv, target);
  if (profileRefusal) return fail(profileRefusal);
  // The direction was decided at planning time; refuse if the world moved.
  if (row.direction === "to_cloud" && owner?.is_remote) return fail("the session is already on a cloud host");
  if (row.direction === "to_local" && !owner?.is_remote) return fail("the session is no longer on a cloud host");
  // The executor sends its own copy, which is an old one once the session runs on another laptop.
  if (!sentFromOwner(row, conv)) return fail(`the session is on ${owner?.label ?? "another machine"} now, and this move was to send it from the machine it was on before; start the move again`);
  // Switched off since the runner loaded its rows: the row stays queued as it is (runnerRowsOf leaves it out too).
  const off = offMachineRefusal(row, conv, devices);
  if (off) return { ok: false, reason: off };
  // Kept for its records since the row was queued: the row ends here, before either machine is touched.
  const held = await heldNow(ctx, userId, row, conv);
  if (held) return fail(held);

  const managed = conv.session_id
    ? await ctx.db
        .query("managed_sessions")
        .withIndex("by_session_id", (q: any) => q.eq("session_id", conv.session_id))
        .first()
    : null;

  await ctx.db.patch(conv._id, {
    migration: { batch_id: row.batch_id, migration_id: row._id, to_device_id: row.to_device_id, started_at: now },
    updated_at: now,
  });
  await ctx.db.patch(row._id, {
    status: "waiting_idle" as const,
    stage: "checking whether a turn is in progress",
    started_at: now,
    updated_at: now,
    attempt: (row.attempt ?? 0) + 1,
    from_device_id: conv.owner_device_id ?? row.from_device_id,
    error: undefined,
  });
  return {
    ok: true,
    conversation_id: conv._id.toString(),
    session_id: conv.session_id,
    direction: row.direction,
    owner_device_id: conv.owner_device_id ?? null,
    owner_is_remote: !!owner?.is_remote,
    owner_online: !!owner && now - owner.last_seen < DEVICE_ONLINE_MS,
    owner_label: owner?.label ?? null,
    to_device_id: row.to_device_id,
    to_label: target.label ?? null,
    project_path: conv.project_path ?? null,
    git_root: conv.git_root ?? null,
    git_remote_url: normalizeRemoteAddress(conv.git_remote_url ?? null),
    worktree_name: conv.worktree_name ?? null,
    worktree_branch: conv.worktree_branch ?? null,
    agent_status: managed?.agent_status ?? null,
    title: conv.title ?? null,
  };
}

export const beginSession = mutation({
  args: { api_token: v.optional(v.string()), migration_id: v.id("session_migrations"), device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performBeginSession(ctx, userId, args);
  },
});

/** Whether a move to the cloud sends the copy that runs: its executor is the session's machine, or no machine owns it. */
function sentFromOwner(row: any, conv: any): boolean {
  return row.direction !== "to_cloud" || !conv?.owner_device_id || conv.owner_device_id === row.executor_device_id;
}

/** Why a move that has begun no longer fits its session, or null: the session went to another machine. The mover stops
 *  and copies what it was told at the begin, which is then neither the running copy nor a machine anything asked about.
 *  A session no machine owned is sent from the executor's copy, so that machine taking it changes nothing. */
export function sourceChanged(row: any, conv: any): string | null {
  if (row.status === "queued" || row.status === "resuming" || TERMINAL_STATUSES.has(row.status)) return null;
  const owner: string | undefined = conv?.owner_device_id;
  const same = row.direction === "to_cloud" ? sentFromOwner(row, conv) : !row.from_device_id || owner === row.from_device_id;
  return same ? null : "it has changed machine since this move began";
}

/** Why a move that has begun may not go on, or null: its session is elsewhere, or a machine it needs is held now. A turn
 *  can take ten minutes to end, so either can come after the begin; both are asked again before the agent is stopped and
 *  before anything is copied. */
async function heldNow(ctx: { db: any }, userId: Id<"users">, row: any, conv: any): Promise<string | null> {
  const changed = sourceChanged(row, conv);
  if (changed) return changed;
  return leaveRefusal(await machineHold(ctx, userId, conv?.owner_device_id ?? row.from_device_id))
    ?? arriveRefusal(await machineHold(ctx, userId, row.to_device_id))
    ?? leaveRefusal(await machineHold(ctx, userId, row.executor_device_id));
}

/** What the idle wait polls: the live agent status, whether the batch was cancelled, and why the move may not go on (heldNow). */
export const sessionFacts = query({
  args: { api_token: v.optional(v.string()), migration_id: v.id("session_migrations") },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const row = await ctx.db.get(args.migration_id);
    if (!row || row.user_id.toString() !== userId.toString()) return null;
    const conv = await ctx.db.get(row.conversation_id);
    const batch = await loadBatch(ctx, userId, row.batch_id);
    const managed = conv?.session_id
      ? await ctx.db
          .query("managed_sessions")
          .withIndex("by_session_id", (q: any) => q.eq("session_id", conv.session_id))
          .first()
      : null;
    const owner = conv?.owner_device_id
      ? await ctx.db
          .query("devices")
          .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", conv.owner_device_id))
          .first()
      : null;
    const now = Date.now();
    return {
      status: row.status,
      batch_cancelled: !!batch?.cancelled_at,
      owner_device_id: conv?.owner_device_id ?? null,
      owner_online: !!owner && now - owner.last_seen < DEVICE_ONLINE_MS,
      agent_status: managed?.agent_status ?? null,
      agent_status_updated_at: managed?.agent_status_updated_at ?? null,
      fenced: !!conv?.migration && conv.migration.migration_id.toString() === row._id.toString(),
      held: await heldNow(ctx, userId, row, conv),
    };
  },
});

/** Progress narration from the runner; also the liveness heartbeat the reaper reads. */
export const reportSession = mutation({
  args: {
    api_token: v.optional(v.string()),
    migration_id: v.id("session_migrations"),
    status: v.optional(v.union(
      v.literal("waiting_idle"), v.literal("quiescing"), v.literal("transferring"), v.literal("switching"), v.literal("resuming"),
    )),
    stage: v.optional(v.string()),
    source_path: v.optional(v.string()),
    destination_path: v.optional(v.string()),
    verification: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const row = await ctx.db.get(args.migration_id);
    if (!row || row.user_id.toString() !== userId.toString()) throw new Error("no such migration");
    if (TERMINAL_STATUSES.has(row.status)) return { ok: false, status: row.status };
    // A runner released before sessionFacts said `held` reports this before it copies, and takes a throw as a failed move.
    if (args.status === "transferring" && row.status !== "transferring") {
      const held = await heldNow(ctx, userId, row, await ctx.db.get(row.conversation_id));
      if (held) throw new Error(`This session can't move: ${held}`);
    }
    await ctx.db.patch(row._id, {
      ...(args.status ? { status: args.status } : {}),
      ...(args.stage !== undefined ? { stage: args.stage } : {}),
      ...(args.source_path !== undefined ? { source_path: args.source_path } : {}),
      ...(args.destination_path !== undefined ? { destination_path: args.destination_path } : {}),
      ...(args.verification !== undefined ? { verification: args.verification } : {}),
      updated_at: Date.now(),
    });
    return { ok: true, status: args.status ?? row.status };
  },
});

/**
 * Ask the CURRENT owner to stop the session's backends. The command goes in
 * the runner user's queue, targeted at the owner device — for a move to the
 * cloud that is the executor itself; for a move back it is the cloud host.
 */
export async function performEnqueueQuiesce(
  ctx: { db: any },
  userId: Id<"users">,
  args: { migration_id: Id<"session_migrations">; mode: "idle" | "force" },
  now = Date.now(),
): Promise<{ command_id: string | null; target_device_id: string | null }> {
  const row = await ctx.db.get(args.migration_id);
  if (!row || row.user_id.toString() !== userId.toString()) throw new Error("no such migration");
  const batch = await loadBatch(ctx, userId, row.batch_id);
  if (args.mode === "force" && batch?.interrupt_on_timeout === false) throw new Error("This move must not interrupt a running turn");
  if (batch?.interrupt_on_timeout === false && batch.cancelled_at) throw new Error("This offload was cancelled before the session stopped");
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv) throw new Error("the session no longer exists");
  const held = await heldNow(ctx, userId, row, conv);
  if (held) throw new Error(`This session can't move: ${held}`);
  // An unowned row moving to the cloud can only be running on the executor
  // (it holds the transcript); a move back always has a remote owner.
  const target: string | undefined = conv.owner_device_id ?? (row.direction === "to_cloud" ? row.executor_device_id : undefined);
  if (!target) return { command_id: null, target_device_id: null };
  const id = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "quiesce_session" as const,
    args: JSON.stringify({ conversation_id: conv._id, session_id: conv.session_id, mode: args.mode, migration_id: row._id }),
    created_at: now,
    target_device_id: target,
  });
  await ctx.db.patch(row._id, { status: "quiescing" as const, stage: args.mode === "force" ? "interrupting the turn and stopping the agent" : "stopping the agent", updated_at: now });
  return { command_id: id.toString(), target_device_id: target };
}

export const enqueueQuiesce = mutation({
  args: {
    api_token: v.optional(v.string()),
    migration_id: v.id("session_migrations"),
    mode: v.union(v.literal("idle"), v.literal("force")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performEnqueueQuiesce(ctx, userId, args);
  },
});

/** Poll a daemon command the runner enqueued (quiesce, resume). */
export const commandStatus = query({
  args: { api_token: v.optional(v.string()), command_id: v.id("daemon_commands") },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const cmd = await ctx.db.get(args.command_id);
    if (!cmd || cmd.user_id.toString() !== userId.toString()) return null;
    const masks = await commandMasksFor(ctx, userId)([cmd]);
    return {
      command: cmd.command,
      created_at: cmd.created_at,
      executed_at: cmd.executed_at ?? null,
      ...commandAnswer(cmd, masks),
      claimed_at: cmd.claimed_at ?? null,
    };
  },
});

/**
 * The flip. One transaction: ownership + project path move to the
 * destination, a targeted resume is enqueued there, the previous owner is
 * told to release, and the fence comes off — so the messages that queued
 * during the transfer belong to the destination the instant it owns the row.
 */
export async function performFinishSession(
  ctx: { db: any },
  userId: Id<"users">,
  args: {
    migration_id: Id<"session_migrations">;
    project_path: string;
    git_root?: string;
    verification?: string;
    source_path?: string;
    /** Whether stopping the source cut a turn; absent when the mover could not tell. */
    interrupted?: boolean;
  },
  now = Date.now(),
): Promise<{ ok: true; resume_command_id: string | null; owner_device_id: string } | { ok: false; reason: string }> {
  const row = await ctx.db.get(args.migration_id);
  if (!row || row.user_id.toString() !== userId.toString()) return { ok: false, reason: "no such migration" };
  if (!IN_FLIGHT_STATUSES.has(row.status)) return { ok: false, reason: `row is ${row.status}` };
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv) return { ok: false, reason: "the session no longer exists" };
  // What was copied is not what runs now, so the flip would drop the newer copy.
  const changed = conv.register_only ? null : sourceChanged(row, conv);
  if (changed) return { ok: false, reason: changed };
  // Sessions moved together from one laptop folder had one tree pushed for all
  // of them (the runner's ledger), so they share the host checkout as they
  // shared the folder; anyone else still holds it exclusively.
  const batchRows = args.source_path === undefined ? [] : await ctx.db
    .query("session_migrations")
    .withIndex("by_batch", (q: any) => q.eq("batch_id", row.batch_id))
    .collect();
  const sharedWith = batchRows
    .filter((r: any) => r._id.toString() !== row._id.toString() && r.to_device_id === row.to_device_id && r.source_path === args.source_path)
    .map((r: any) => r.conversation_id.toString());
  let moved: Awaited<ReturnType<typeof performMoveSessionToDevice>>;
  try {
    moved = await performMoveSessionToDevice(ctx, userId, {
      conversation_id: row.conversation_id,
      owner_device_id: row.to_device_id,
      project_path: args.project_path,
      resume: true,
      shared_with: sharedWith,
      interrupted: args.interrupted,
    });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  await ctx.db.patch(row.conversation_id, {
    migration: undefined,
    session_error: undefined,
    ...(args.git_root ? { git_root: args.git_root } : {}),
    updated_at: now,
  });
  await ctx.db.patch(row._id, {
    status: "resuming" as const,
    stage: "resuming on the destination",
    destination_path: args.project_path,
    ...(args.source_path !== undefined ? { source_path: args.source_path } : {}),
    ...(args.verification !== undefined ? { verification: args.verification } : {}),
    resume_command_id: moved.command_id ?? undefined,
    updated_at: now,
  });
  return { ok: true, resume_command_id: moved.command_id ?? null, owner_device_id: moved.owner_device_id };
}

/**
 * Who holds the host checkout a move would land in, asked BEFORE the push by
 * CLIs released before moves merged into the checkout: their push resets it,
 * so a holder's uncommitted work would be lost if the check waited for the
 * handoff, and they land beside it instead. Rows of this batch are the
 * runner's to coordinate (one push per laptop folder) and never count.
 */
export async function performCheckoutHolder(ctx: { db: any }, userId: Id<"users">, args: { migration_id: Id<"session_migrations">; project_path: string }) {
  const row = await ctx.db.get(args.migration_id);
  if (!row || row.user_id.toString() !== userId.toString()) return null;
  const batch = await ctx.db.query("session_migrations").withIndex("by_batch", (q: any) => q.eq("batch_id", row.batch_id)).collect();
  const occupant = await findSharedCheckoutOccupant(ctx, userId, row.to_device_id, {
    projectPath: args.project_path,
    sharedWith: batch.map((r: any) => r.conversation_id.toString()),
  });
  return occupant ? { conversation_id: occupant.conversation_id, short_id: occupant.short_id, title: occupant.title } : null;
}

export const checkoutHolder = query({
  args: { api_token: v.optional(v.string()), migration_id: v.id("session_migrations"), project_path: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    return performCheckoutHolder(ctx, userId, args);
  },
});

export const finishSession = mutation({
  args: {
    api_token: v.optional(v.string()),
    migration_id: v.id("session_migrations"),
    project_path: v.string(),
    git_root: v.optional(v.string()),
    verification: v.optional(v.string()),
    source_path: v.optional(v.string()),
    interrupted: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performFinishSession(ctx, userId, args);
  },
});

/** done / failed after the resume was observed (or gave up). */
export const confirmSession = mutation({
  args: {
    api_token: v.optional(v.string()),
    migration_id: v.id("session_migrations"),
    ok: v.boolean(),
    error: v.optional(v.string()),
    stage: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const row = await ctx.db.get(args.migration_id);
    if (!row || row.user_id.toString() !== userId.toString()) throw new Error("no such migration");
    if (TERMINAL_STATUSES.has(row.status)) return { ok: false, status: row.status };
    const now = Date.now();
    const batch = await loadBatch(ctx, userId, row.batch_id);
    if (args.ok && batch?.interrupt_on_timeout === false) {
      const resume = row.resume_command_id ? await ctx.db.get(row.resume_command_id) : null;
      if (!resume?.executed_at || resume.error) {
        args.ok = false;
        args.error = "The session moved, but destination continuation was not confirmed. Open it on the destination before retrying.";
        args.stage = undefined;
      }
    }
    await ctx.db.patch(row._id, {
      status: args.ok ? ("done" as const) : ("failed" as const),
      stage: args.stage ?? (args.ok ? "running on the destination" : undefined),
      error: args.ok ? undefined : (args.error ?? "unknown error"),
      finished_at: now,
      updated_at: now,
    });
    return { ok: true, status: args.ok ? "done" : "failed" };
  },
});

/** Any step failed: lift the fence, record why. The session stays where it was. */
export async function performFailSession(
  ctx: { db: any },
  userId: Id<"users">,
  args: { migration_id: Id<"session_migrations">; error: string; cancelled?: boolean; restore?: boolean },
  now = Date.now(),
): Promise<{ ok: boolean; status: MigrationStatus }> {
  const row = await ctx.db.get(args.migration_id);
  if (!row || row.user_id.toString() !== userId.toString()) throw new Error("no such migration");
  if (TERMINAL_STATUSES.has(row.status)) return { ok: false, status: row.status };
  await clearFence(ctx, row);
  // The runner stopped a running session for a move that then failed: it
  // starts again where it is, so a failed move leaves nothing interrupted.
  if (args.restore) {
    const conv = await ctx.db.get(row.conversation_id);
    if (conv?.owner_device_id) await enqueueTargetedResume(ctx, userId, conv, conv.owner_device_id, conv.project_path);
  }
  const status = args.cancelled ? ("cancelled" as const) : ("failed" as const);
  await ctx.db.patch(row._id, {
    status,
    error: args.cancelled ? undefined : args.error.slice(0, 2000),
    stage: args.cancelled ? args.error.slice(0, 200) : undefined,
    finished_at: now,
    updated_at: now,
  });
  return { ok: true, status };
}

export const failSession = mutation({
  args: { api_token: v.optional(v.string()), migration_id: v.id("session_migrations"), error: v.string(), cancelled: v.optional(v.boolean()), restore: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performFailSession(ctx, userId, args);
  },
});

// ── The web's view ───────────────────────────────────────────────────────────

/**
 * Sessions the user can migrate, grouped by the device that runs them. Read
 * through by_owner_device per device (bounded per device), so an account with
 * years of history still answers in one small pass. Live status is joined by
 * the web from its inbox rows; this is the roster.
 */
export const candidates = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const devices = await ctx.db
      .query("devices")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
      .collect();
    const out: any[] = [];
    {
      for (const c of await annotateHeld(ctx, userId, await collectMigrationCandidates(ctx, userId, devices))) {
        out.push({
          held_reason: c.held,
          _id: c._id,
          short_id: c.short_id ?? null,
          title: c.title ?? null,
          owner_device_id: c.owner_device_id ?? null,
          agent_type: c.agent_type ?? null,
          project_path: c.project_path ?? null,
          worktree_name: c.worktree_name ?? null,
          worktree_branch: c.worktree_branch ?? null,
          updated_at: c.updated_at ?? 0,
          has_pending_messages: !!c.has_pending_messages,
          migration: c.migration ? { batch_id: c.migration.batch_id, migration_id: c.migration.migration_id } : null,
          cloud_placement: c.cloud_placement ?? null,
          inbox_stashed_at: c.inbox_stashed_at ?? null,
          inbox_dismissed_at: c.inbox_dismissed_at ?? null,
        });
      }
    }
    out.sort((a, b) => b.updated_at - a.updated_at);
    return out;
  },
});

const MAX_LISTED_BATCHES = 12;

export const listBatches = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const batches = await ctx.db
      .query("migration_batches")
      .withIndex("by_user_created", (q: any) => q.eq("user_id", userId))
      .order("desc")
      .take(MAX_LISTED_BATCHES);
    const out: any[] = [];
    for (const b of batches) {
      const rows = await batchRowsOf(ctx, b.batch_id);
      const summary = summarizeBatch(rows, b.cancelled_at);
      out.push({
        batch_id: b.batch_id,
        ...(b.resource_offload ? { resource_offload: b.resource_offload } : {}),
        to_device_id: b.to_device_id,
        created_at: b.created_at,
        updated_at: Math.max(b.updated_at, ...rows.map((r: any) => r.updated_at ?? 0)),
        cancelled_at: b.cancelled_at ?? null,
        wait_for_idle_ms: b.wait_for_idle_ms,
        interrupt_on_timeout: b.interrupt_on_timeout ?? true,
        concurrency: b.concurrency,
        executor_device_ids: b.executor_device_ids,
        ...summary,
        rows: rows
          .sort((a: any, b2: any) => a.position - b2.position)
          .map((r: any) => ({
            migration_id: r._id,
            conversation_id: r.conversation_id,
            session_id: r.session_id ?? null,
            title: r.title ?? null,
            short_id: r.short_id ?? null,
            direction: r.direction,
            from_device_id: r.from_device_id ?? null,
            to_device_id: r.to_device_id,
            executor_device_id: r.executor_device_id,
            status: r.status,
            stage: r.stage ?? null,
            error: r.error ?? null,
            attempt: r.attempt,
            started_at: r.started_at ?? null,
            finished_at: r.finished_at ?? null,
            updated_at: r.updated_at,
            source_path: r.source_path ?? null,
            destination_path: r.destination_path ?? null,
            verification: r.verification ?? null,
          })),
      });
    }
    return out;
  },
});

// ── Reaper ───────────────────────────────────────────────────────────────────

/**
 * A runner that died mid-row (laptop closed, daemon restarted) leaves a fenced
 * conversation nobody serves. Every few minutes: any in-flight row that has
 * not reported for STALE_MIGRATION_MS fails and its fence lifts, so messages
 * flow again to wherever the session still lives.
 */
export async function performReapStale(ctx: { db: any }, now = Date.now()): Promise<{ reaped: number }> {
  const recent = await ctx.db
    .query("session_migrations")
    .withIndex("by_user_created")
    .order("desc")
    .take(500);
  let reaped = 0;
  for (const row of recent) {
    if (!isStaleMigration(row, now)) continue;
    await clearFence(ctx, row);
    await ctx.db.patch(row._id, {
      status: "failed" as const,
      error: "the migration runner stopped reporting (its machine may have gone offline); the session stays where it was",
      stage: undefined,
      finished_at: now,
      updated_at: now,
    });
    reaped++;
  }
  return { reaped };
}

export const reapStale = internalMutation({
  args: {},
  handler: async (ctx) => performReapStale(ctx),
});

/**
 * "Run here" on a laptop. A session that lives on a cloud host comes back as
 * a move (its work and transcript transferred, then resumed here); flipping
 * ownership alone resumed the laptop's stale copy and left the host's work
 * behind. A row still waiting to be placed never reached the host, so there is
 * nothing to bring back: it re-homes, which also clears the park. Anything
 * else re-homes as before.
 */
export const runHere = mutation({
  args: { api_token: v.optional(v.string()), conversation_id: v.string(), device_id: v.string(), request_id: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performRunHere(ctx, userId, args);
  },
});

/** The conversation's migration row that is still queued or running, if any (a queued row holds no fence yet). */
async function openMigrationOf(ctx: { db: any }, userId: Id<"users">, conversationId: Id<"conversations">) {
  const rows = await ctx.db
    .query("session_migrations")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId))
    .collect();
  for (const row of rows) {
    if (row.user_id.toString() !== userId.toString() || TERMINAL_STATUSES.has(row.status)) continue;
    if (row.status === "queued" && (await loadBatch(ctx, userId, row.batch_id))?.cancelled_at) continue;
    return row as { batch_id: string; to_device_id: string };
  }
  return null;
}

export async function performRunHere(ctx: any, userId: Id<"users">, args: { conversation_id: string; device_id: string; request_id?: string }) {
  const conv = await findPullableConversation(ctx, userId, args.conversation_id);
  if (!conv) throw new Error("not your conversation (you can only move a session you run or own, or one visible to your team)");
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const owner = devices.find((d: any) => d.device_id === conv.owner_device_id);
  const target = devices.find((d: any) => d.device_id === args.device_id);
  // A move already under way answers for a second press toward the same
  // machine (the press is the person asking where it stands, and the header
  // shows that). Toward another machine it must be cancelled first.
  const open = await openMigrationOf(ctx, userId, conv._id);
  if (open) {
    if (open.to_device_id === args.device_id) {
      return { ok: true as const, command_id: null, device_id: args.device_id, label: target?.label ?? "", batch_id: open.batch_id };
    }
    const heading = devices.find((d: any) => d.device_id === open.to_device_id);
    throw new Error(`already moving to ${heading?.label ?? "another machine"}; cancel that move first`);
  }
  // A row still waiting in the work queue never ran, so there is nothing to
  // migrate: the reassign below starts it on the target (workQueue.startQueuedOn).
  if (conv.start_queue_key === undefined && owner?.is_remote && conv.cloud_placement !== "pending" && target && !target.is_remote && conv.user_id.toString() === userId.toString()) {
    const batch = await performCreateBatch(ctx, userId, { conversation_ids: [conv._id.toString()], to_device_id: args.device_id, interrupt_on_timeout: false });
    if (batch.batch_id) return { ok: true as const, command_id: batch.command_ids[0], device_id: args.device_id, label: target.label ?? "", batch_id: batch.batch_id };
    throw new Error(batch.skipped[0]?.reason ?? "this session cannot be brought back right now");
  }
  return performReassignToDevice(ctx, userId, { conversation_id: conv._id, device_id: args.device_id, request_id: args.request_id });
}
