// A milestone judged again on its own after its work went live (ct-103719;
// lib/priorityRecheck.ts says when it asks and what it may spend): `check`
// claims a due recheck, asks the pass's model about that one milestone, and
// `settle` writes a done verdict the way the pass writes a judged done (no
// done_set_by), laid through holdPersonSteps, then brings the priority's
// status in line (lib/priorityLinks settleStatus): its last critical
// milestone done finishes it. A not-done verdict writes nothing.

import { v } from "convex/values";
import { internalAction, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { runModelCall } from "./modelCalls";
import { PRIORITY_PASS_DAILY_USD, callScope, runsOfDay } from "./priorityPassRun";
import { settleStatus } from "./lib/priorityLinks";
import { holdPersonSteps, withDone } from "./lib/priorityPassSteps";
import { carriedSessions } from "./retireOnLive";
import { prioritiesOn } from "./lib/priorityPassSchedule";
import { vendorReadable } from "./priorityPassInputs";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { askRecheck, recheckSpentToday, recheckableStep, recheckablePriority } from "./lib/priorityRecheck";
import { parseRecheckReply, recheckRequest, type RecheckEvent, type RecheckInput } from "./lib/priorityRecheckPrompt";

// Codegen catches up on the next push.
const self = (internal as any).priorityRecheck;

/** The newest sessions on the milestone shown, and the pull request rows read for them (a row can be large). */
const SESSIONS_SHOWN = 8;
const SESSIONS_READ = 100;
const PR_ROWS_READ = 6;
/** The newest messages the person typed in each session shown. */
const TYPED_SHOWN = 2;
/** The newest sends read for them: a team session holds teammates' sends too. */
const TYPED_READ = 10;
const CALL_TIMEOUT_MS = 60_000;

/** What the priority's owner last typed in a session (TYPED_SHOWN messages, oldest first): never a teammate's send, nor a decision card's pick. */
async function typedIn(ctx: { db: any }, c: Doc<"conversations">, owner: Id<"users">): Promise<Array<{ text: string; at: number }>> {
  const sends: Doc<"user_sends">[] = await ctx.db.query("user_sends").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", c._id)).order("desc").take(TYPED_READ);
  const own = sends.filter((u) => String(u.user_id) === String(owner) && u.text.trim() && !u.decision?.picked).slice(0, TYPED_SHOWN);
  return own.reverse().map((u) => ({ text: u.text, at: u.timestamp }));
}

/**
 * The milestone's newest sessions as the call reads them, kept as the pass
 * keeps a priority's (priorityPassInputs passInputs): only the owner's own,
 * still in the priority's workspace, and whose team's data may go to the
 * model vendor.
 */
async function sessionsOn(ctx: { db: any }, p: Doc<"priorities">, stepKey: string): Promise<RecheckInput["sessions"]> {
  const held: Doc<"conversations">[] = await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", p._id)).order("desc").take(SESSIONS_READ);
  let prRows = PR_ROWS_READ;
  const out: RecheckInput["sessions"] = [];
  const vis = sessionVisibility(ctx);
  const mayRead = vendorReadable(ctx, p.workspace);
  const shown: Doc<"conversations">[] = [];
  for (const c of held) {
    if (shown.length >= SESSIONS_SHOWN) break;
    // Only a session in the priority's own workspace: one filed here from another (placedAcrossWorkspaces) is read by no check of this one.
    if (c.priority_step_key !== stepKey || String(c.user_id) !== String(p.user_id) || (await vis.workspaceOf(c)) !== p.workspace || !(await mayRead(c))) continue;
    shown.push(c);
  }
  for (const c of shown) {
    const prs = new Map<string, RecheckInput["sessions"][number]["prs"][number]>();
    if (c.pr_status) prs.set(String(c.pr_status.pr_id), { ref: `${c.pr_status.repository}#${c.pr_status.number}`, state: c.pr_status.state, title: c.pr_status.title ?? "", at: c.pr_status.at });
    for (const link of await ctx.db.query("pull_request_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", c._id)).take(5)) {
      if (prs.has(String(link.pull_request_id)) || prRows <= 0) continue;
      prRows--;
      const pr: Doc<"pull_requests"> | null = await ctx.db.get(link.pull_request_id);
      if (pr) prs.set(String(pr._id), { ref: `${pr.repository}#${pr.number}`, state: pr.state, title: pr.title, at: (pr.state === "merged" ? pr.merged_at : pr.state === "closed" ? pr.closed_at : pr.created_at) ?? pr.updated_at });
    }
    out.push({
      title: c.title ?? "",
      last_active: c.last_turn_at ?? c.updated_at,
      pin: c.thread_state ? { text: c.thread_state, at: c.thread_state_at ?? null } : null,
      summary: c.idle_summary ?? null,
      typed: await typedIn(ctx, c, p.user_id),
      prs: [...prs.values()],
    });
  }
  return out;
}

/** What the call reads about one milestone of `p` at `now`. */
export async function recheckInput(ctx: { db: any }, p: Doc<"priorities">, stepKey: string, events: RecheckEvent[], now: number): Promise<RecheckInput> {
  const user: Doc<"users"> | null = await ctx.db.get(p.user_id);
  const step = p.steps.find((s) => s.key === stepKey)!;
  return {
    person: user?.name ?? "this person",
    now,
    priority: { short_id: p.short_id, title: p.title, summary: p.summary },
    milestones: p.steps.filter((s) => !s.dropped).map((s) => ({ key: s.key, title: s.title, tier: s.tier, done: s.done })),
    step: { key: step.key, title: step.title },
    sessions: await sessionsOn(ctx, p, step.key),
    events,
  };
}

type Claim = { skip: string } | { wait: number } | { input: RecheckInput; workspace: string; budgeted: boolean; model: string };

/**
 * A due recheck, claimed: running from now, with what the call reads. Waits
 * (a job at its new time) while a later ask moved it on; stands down, settled
 * as skipped, when the milestone or its priority can no longer be judged, the
 * feature went off, or the pair's day's spend leaves no room for the call.
 */
export const claim = internalMutation({
  args: { recheck_id: v.id("priority_rechecks") },
  handler: async (ctx, args): Promise<Claim> => {
    const row = await ctx.db.get(args.recheck_id);
    if (!row || row.status !== "pending") return { skip: "not pending" };
    const now = Date.now();
    if (row.due_at > now) {
      await ctx.scheduler.runAt(row.due_at, self.check, args);
      return { wait: row.due_at };
    }
    const skip = async (error: string): Promise<Claim> => {
      await ctx.db.patch(row._id, { status: "skipped", error, ran_at: now, cost_usd: 0 });
      return { skip: error };
    };
    const p = await ctx.db.get(row.priority_id);
    const step = p?.steps.find((s) => s.key === row.step_key);
    if (!p || !step || !recheckablePriority(p) || !recheckableStep(step)) return skip("the milestone is no longer one to judge");
    if (!(await prioritiesOn(ctx, row.workspace))) return skip("the priorities feature is off here");
    const passSpent = (await runsOfDay(ctx, row.user_id, row.workspace, now)).filter((r) => !r.catch_up).reduce((sum, r) => sum + (r.cost_usd ?? 0), 0);
    if (passSpent + (await recheckSpentToday(ctx, row.user_id, row.workspace, now, row._id)) + row.held_usd > PRIORITY_PASS_DAILY_USD) return skip("daily ceiling");
    await ctx.db.patch(row._id, { status: "running", ran_at: now });
    const budget = await ctx.db.query("team_budgets").withIndex("by_workspace", (q: any) => q.eq("workspace", row.workspace)).first();
    return {
      input: await recheckInput(ctx, p, step.key, row.events, now),
      workspace: row.workspace,
      budgeted: (budget?.cap_usd ?? 0) > 0,
      model: row.model,
    };
  },
});

/**
 * A call's verdict. Done: the milestone, if a recheck may still judge it
 * (open, its done state nobody's, no task or pull request on it), is done at
 * its newest event's time, written as the pass writes a judged done and laid
 * through holdPersonSteps; then the priority's status follows its critical
 * path. Not done, or an error: the row records it and nothing else moves.
 */
export const settle = internalMutation({
  args: { recheck_id: v.id("priority_rechecks"), cost_usd: v.number(), done: v.optional(v.boolean()), reason: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, args): Promise<Doc<"priority_rechecks">["status"] | null> => {
    const row = await ctx.db.get(args.recheck_id);
    if (!row || row.status !== "running") return null;
    const finish = async (status: Doc<"priority_rechecks">["status"], fields: Partial<Doc<"priority_rechecks">> = {}) => {
      await ctx.db.patch(row._id, { status, cost_usd: args.cost_usd, ...(args.reason ? { reason: args.reason } : {}), ...fields });
      return status;
    };
    if (args.error || args.done === undefined) return finish("error", { error: args.error ?? "no verdict" });
    if (!args.done) return finish("not_done");
    const p = await ctx.db.get(row.priority_id);
    const step = p?.steps.find((s) => s.key === row.step_key);
    if (!p || !step || !recheckablePriority(p) || !recheckableStep(step)) return finish("skipped", { error: "the milestone changed while the model read" });
    const now = Date.now();
    const at = Math.min(now, Math.max(0, ...row.events.map((e) => e.at)) || now);
    const next = { ...withDone(step, true, step, new Map(), now), done_at: at };
    await ctx.db.patch(p._id, { steps: holdPersonSteps(p.steps, p.steps.map((s) => (s.key === step.key ? next : s))), updated_at: now });
    await settleStatus(ctx, p._id);
    return finish("done");
  },
});

/** One recheck (lib/priorityRecheck askRecheck): claim it, ask the model, settle. */
export const check = internalAction({
  args: { recheck_id: v.id("priority_rechecks") },
  handler: async (ctx, args): Promise<void> => {
    const claimed: Claim = await ctx.runMutation(self.claim, args);
    if (!("input" in claimed)) return;
    const reply = await runModelCall(ctx, callScope(claimed.workspace), "grouping", recheckRequest(claimed.input, claimed.model), "Milestone recheck", CALL_TIMEOUT_MS, { budgeted: claimed.budgeted });
    if (!reply.ok) return void (await ctx.runMutation(self.settle, { ...args, cost_usd: reply.cost_usd, error: reply.error }));
    const verdict = parseRecheckReply(reply.json);
    await ctx.runMutation(self.settle, { ...args, cost_usd: reply.cost_usd, ...(verdict ?? { error: "unreadable reply" }) });
  },
});

/** A deploy went live (deploys.ts onDeployStatus): each session owning a commit it carries asks for its milestone's recheck. */
export const onDeployLive = internalMutation({
  args: { deploy: v.id("deploys") },
  handler: async (ctx, args): Promise<number> => {
    const d = await ctx.db.get(args.deploy);
    if (!d || d.status !== "live" || !d.sha || !d.repository || !(await prioritiesOn(ctx, d.workspace))) return 0;
    let asked = 0;
    for (const id of await carriedSessions(ctx, d)) {
      const conv: Doc<"conversations"> | null = await ctx.db.get(id as Id<"conversations">);
      if (conv && (await askRecheck(ctx, conv, { kind: "shipped", at: d.live_at ?? Date.now(), ref: d.short_id }))) asked++;
    }
    return asked;
  },
});
