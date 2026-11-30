// When a milestone the pass judges is checked again on its own (ct-103719):
// a milestone with tasks follows its tasks, and one with pull requests follows
// them (lib/priorityLinks recomputeStepDone); one with neither is done only
// when a model judges it so, which used to wait for a full pass. Now its work
// going live asks for a small call about that milestone alone: a pull request
// of one of its sessions merging (lib/priorityLinks pullRequestMoved), a
// deploy going live with one of its sessions' commits (priorityRecheck
// onDeployLive), or one of its sessions pinning done (conversations
// setThreadState).
//
// A burst of those costs one call: the first ask writes a pending
// priority_rechecks row due RECHECK_DEBOUNCE_MS on, and each later ask moves
// it to RECHECK_DEBOUNCE_MS after itself, never past RECHECK_MAX_WAIT_MS after
// the first. A milestone is called about at most once per RECHECK_GAP_MS, so a
// session that pins done every turn does not buy a call each turn. A call
// spends from the pair's daily pass ceiling (priorityPassRun
// PRIORITY_PASS_DAILY_USD), which counts what rechecks spent
// (recheckSpentToday). priorityRecheck.ts makes the call and writes its verdict.
//
// Leaf: the hot paths call askRecheck, which reads the session's priority and
// one index row before anything.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { PRIORITY_PASS_MODEL } from "./priorityPass";
import { prioritiesOn } from "./priorityPassSchedule";
import { worstCaseCost } from "./teamBudget";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const RECHECK_DEBOUNCE_MS = 5 * MINUTE;
export const RECHECK_MAX_WAIT_MS = 20 * MINUTE;
/** The least time between two calls about one milestone. */
export const RECHECK_GAP_MS = 30 * MINUTE;
/** A pending recheck this far past its time lost its job: the next ask starts a new one. */
export const RECHECK_STALE_MS = 10 * MINUTE;
/** The events one pending recheck keeps, newest last. */
const EVENTS_KEPT = 10;
/** The most of a pair's rechecks of the last day a spend check reads. */
const DAY_READ = 500;

export const RECHECK_CAPS = { prompt_chars: 12_000, max_tokens: 400 } as const;
export const RECHECK_MODEL = PRIORITY_PASS_MODEL;
/** The worst a call can cost: the largest prompt and every output token. */
export const RECHECK_HOLD_USD = worstCaseCost(RECHECK_MODEL, RECHECK_CAPS.prompt_chars + 2_000, RECHECK_CAPS.max_tokens);

export type RecheckEvent = { kind: "pr_merged" | "shipped" | "done_pin"; at: number; ref?: string };

/** A priority whose milestones a recheck may judge: not done, set aside or merged. */
export const recheckablePriority = (p: Pick<Doc<"priorities">, "status">): boolean => p.status === "active" || p.status === "quiet";

/**
 * A milestone a recheck may judge: open, not dropped, whose done state nobody
 * set (the person's not-done stands, as their done does), and with no task or
 * pull request to decide it.
 */
export const recheckableStep = (s: Doc<"priorities">["steps"][number]): boolean =>
  !s.dropped && !s.done && !s.done_set_by && !s.refs.some((r) => r.kind === "task" || r.kind === "pr");

/** The milestone's newest recheck row. */
export const latestRecheck = (ctx: { db: any }, priorityId: Id<"priorities">, stepKey: string): Promise<Doc<"priority_rechecks"> | null> =>
  ctx.db.query("priority_rechecks").withIndex("by_priority_step_at", (q: any) => q.eq("priority_id", priorityId).eq("step_key", stepKey)).order("desc").first();

/** When a pending recheck should run after an ask at `now`: RECHECK_DEBOUNCE_MS on, never past RECHECK_MAX_WAIT_MS after its first ask, never earlier than it was due. */
export const debouncedDue = (row: Pick<Doc<"priority_rechecks">, "first_at" | "due_at">, now: number): number =>
  Math.max(row.due_at, Math.min(now + RECHECK_DEBOUNCE_MS, row.first_at + RECHECK_MAX_WAIT_MS));

/**
 * Work on `conv` went live, or it pinned done: when it sits on a milestone a
 * recheck may judge, that milestone is checked again soon, once for the whole
 * burst. A context with no scheduler asks for nothing. Returns whether it
 * asked (a new recheck, or a pending one moved).
 */
export async function askRecheck(ctx: { db: any; scheduler?: any }, conv: Pick<Doc<"conversations">, "priority_id" | "priority_step_key">, event: RecheckEvent): Promise<boolean> {
  if (!ctx.scheduler || !conv.priority_id || !conv.priority_step_key) return false;
  const p: Doc<"priorities"> | null = await ctx.db.get(conv.priority_id);
  const step = p?.steps.find((s) => s.key === conv.priority_step_key);
  if (!p || !step || !recheckablePriority(p) || !recheckableStep(step) || !(await prioritiesOn(ctx, p.workspace))) return false;
  const now = Date.now();
  const last = await latestRecheck(ctx, p._id, step.key);
  if (last?.status === "pending" && last.due_at < now - RECHECK_STALE_MS) await ctx.db.patch(last._id, { status: "error", error: "its job never ran" });
  else if (last?.status === "pending") {
    await ctx.db.patch(last._id, { due_at: debouncedDue(last, now), events: [...last.events, event].slice(-EVENTS_KEPT) });
    return true;
  }
  const due_at = Math.max(now + RECHECK_DEBOUNCE_MS, last?.ran_at ? last.ran_at + RECHECK_GAP_MS : 0);
  const recheck_id = await ctx.db.insert("priority_rechecks", {
    user_id: p.user_id, workspace: p.workspace, priority_id: p._id, step_key: step.key, status: "pending", first_at: now, due_at, events: [event], model: RECHECK_MODEL, held_usd: RECHECK_HOLD_USD,
  });
  await ctx.scheduler.runAt(due_at, (internal as any).priorityRecheck.check, { recheck_id });
  return true;
}

/** What the pair's rechecks of the last day spent, one not yet settled at its hold; `except` leaves one out. */
export async function recheckSpentToday(ctx: { db: any }, userId: Id<"users">, workspace: string, now: number, except?: Id<"priority_rechecks">): Promise<number> {
  const rows: Doc<"priority_rechecks">[] = await ctx.db
    .query("priority_rechecks")
    .withIndex("by_user_workspace_at", (q: any) => q.eq("user_id", userId).eq("workspace", workspace).gte("first_at", now - DAY))
    .take(DAY_READ);
  return rows.reduce((sum, r) => (String(r._id) === String(except) ? sum : sum + (r.status === "pending" || r.status === "running" ? r.held_usd : r.cost_usd ?? 0)), 0);
}
