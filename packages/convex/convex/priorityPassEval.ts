// The priorities pass for calibration (packages/evals/scripts/priorities-measure.ts).
//
// `evalPass` runs the pass from empty over a window and returns what it would
// have written, writing nothing. It reads through passInputs and asks through
// the same request builder, parser and merge as the pass (priorityPassRun.ts),
// chunk after chunk oldest first, carrying each chunk's priorities into the
// next chunk's input in memory, so its end state is what a chain of first
// passes would leave. Every session reads as it stood at the window's end
// (passInputs `now`), and the result's `end` resumes a replay from there: a
// caller stepping the window end forward plays the pass through time as live
// runs it. Calls go on codecast's own key; a team's vendor refusal
// and the regulated-team filter hold as for any pass. Internal, so staff run
// it (packages/convex/run.sh).

import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { runModelCall } from "./modelCalls";
import { mergePriorities, priorityPassRequest, sameTitle, type MergePlan, type PassPlanRef, type PassPriority, type PassTask, type PassUnfiled, type PriorityPassInput } from "./lib/priorityPass";
import { parsePriorityPassOutput } from "./lib/priorityPassParse";
import { tierPriority } from "./lib/priorityTaskTier";
import { criticalPath, pathStatus } from "@codecast/shared/contracts/priorities";
import { LATE_MARGIN_MS, MINUTE, type PassInputs } from "./priorityPassInputs";
import { PASS_TIMEOUT_MS, callScope, fittingPrefix, runShare } from "./priorityPassRun";

/** The most teams of the person a calibration run lists. */
const MEMBERSHIPS_READ = 500;
// Codegen catches up on the next push.
const inputs = (internal as any).priorityPassInputs;

/** A calibration action starts no model call past this, so the call it starts ends inside Convex's ten-minute action limit; it returns `resume` instead. */
const EVAL_CALLS_START_WITHIN_MS = 4 * MINUTE;

type EvalOutput = NonNullable<ReturnType<typeof parsePriorityPassOutput>["output"]>;

/** Where a calibration run stands between chunks: the next chunk's cursor and the priorities so far. */
export type EvalState = {
  cursor_at: number;
  priorities: PassPriority[];
  /** Every task a read session or call showed and every task the replay made, newest status, and the replay's priority once it holds the task (readTask): what a priority's linked tasks read. */
  tasks: PassTask[];
  /** Every plan a read session showed, for the plans a priority links. */
  plans?: PassPlanRef[];
  /** The last pri-N given out in memory. */
  next_id: number;
  /** The last task the replay made (a new task "pt-N"). */
  next_task?: number;
  /** Sessions read and left unassigned, newest first (a local replay's recent-unfiled block). */
  unfiled?: PassUnfiled[];
};

/**
 * A task the replay reads again: everything as the read shows it but its
 * priority, which stays the replay's once it holds the task. A later read
 * would otherwise bring back the tier a live pass wrote since.
 */
export function readTask(tasks: Map<string, PassTask>, t: PassTask): void {
  const held = tasks.get(t.short_id);
  tasks.set(t.short_id, held ? { ...t, priority: held.priority } : t);
}

export type EvalChunk = { cursor_at: number; read_to: number; sessions: string[]; output: EvalOutput; dropped: string[]; plan: MergePlan; cost_usd: number };

export type EvalResult = {
  /** One per model call, oldest first, with the reply as parsed and the plan it made. */
  outputs: EvalChunk[];
  /** The end state: every priority the passes would have left, with its tasks, plans and sessions. */
  priorities: PassPriority[];
  cost_usd: number;
  /** Every session the window held for this workspace, whether or not its prompt fit it. */
  sessions_read: Array<{ id: string; title: string }>;
  /** Sessions a prompt left out for length: the model never saw them. */
  omitted: string[];
  /** Set when the window is not finished: call again with it as `resume`. */
  resume?: EvalState;
  /** Where the run stands when it returns, finished or not: `resume` for a call over a later window end. */
  end: EvalState;
};

/**
 * A plan applied to in-memory priorities as applyPlan applies it to the rows
 * (a calibration run has no person settings to keep): its merges carry their
 * links to the survivor, its links tier the open tasks they name (one a
 * person chose keeps its priority) and make its new tasks ("pt-N"), and every
 * priority's linked tasks then settle its status (shared pathStatus, as
 * settleStatus does).
 */
export function applyPlanInMemory(state: EvalState, plan: MergePlan, input: PriorityPassInput): Pick<EvalState, "priorities" | "next_id" | "tasks" | "next_task"> {
  const known = new Map<string, { title: string; last_active: number }>();
  for (const p of state.priorities) for (const s of p.sessions) known.set(s.id, s);
  for (const s of input.sessions) known.set(s.id, s);
  for (const s of input.unfiled ?? []) if (!known.has(s.id)) known.set(s.id, s);
  const tasks = new Map(state.tasks.map((t) => [t.short_id, { ...t }]));
  const plans = new Map((state.plans ?? []).map((pl) => [pl.short_id, pl]));
  for (const s of input.sessions) for (const pl of s.plans ?? []) plans.set(pl.short_id, pl);
  const byId = new Map(state.priorities.map((p) => [p.short_id, { ...p, sessions: [...p.sessions], tasks: [...p.tasks], plans: [...p.plans] }]));
  const ids = new Map<string, string>();
  const target = (ref: string) => byId.get(ids.get(ref) ?? ref);
  let next_id = state.next_id;
  let next_task = state.next_task ?? 0;
  for (const c of plan.creates) {
    const short_id = `pri-${++next_id}`;
    ids.set(c.ref, short_id);
    byId.set(short_id, { short_id, title: c.title, summary: c.summary, status: c.status, person_pos: null, ai_rank: c.ai_rank, serves: c.serves, tasks: [], plans: [], last_active_at: c.last_active_at, sessions: [] });
  }
  for (const u of plan.updates) {
    const p = byId.get(u.short_id);
    if (!p) continue;
    const { done_at: _d, pass_at: _p, ...patch } = u.patch;
    Object.assign(p, patch);
  }
  for (const m of plan.merges) {
    const gone = byId.get(m.short_id);
    const into = target(m.merged_into);
    byId.delete(m.short_id);
    if (!gone || !into) continue;
    for (const t of gone.tasks) if (!into.tasks.some((x) => x.short_id === t.short_id)) into.tasks.push(t);
    for (const pl of gone.plans) if (!into.plans.some((x) => x.short_id === pl.short_id)) into.plans.push(pl);
  }
  const detach = (session: string) => {
    for (const p of byId.values()) p.sessions = p.sessions.filter((s) => s.id !== session);
  };
  for (const s of plan.sessions) {
    const p = target(s.priority);
    if (!p) continue;
    detach(s.session);
    const info = known.get(s.session);
    p.sessions.push({ id: s.session, title: info?.title ?? "", last_active: info?.last_active ?? 0 });
  }
  for (const id of plan.unmap) detach(id);
  for (const u of plan.unlinks ?? []) {
    const p = byId.get(u.priority);
    if (!p) continue;
    if (u.kind === "task") p.tasks = p.tasks.filter((t) => !(t.short_id === u.id && t.by === "pass"));
    else p.plans = p.plans.filter((pl) => !(pl.short_id === u.id && pl.by === "pass"));
  }
  for (const l of plan.links ?? []) {
    const p = target(l.priority);
    if (!p) continue;
    for (const { id, critical } of l.tasks) {
      const task = tasks.get(id);
      if (!task) continue;
      const had = p.tasks.find((t) => t.short_id === id);
      const tier = tierPriority(task.priority, critical);
      // As writeLinks: never a task whose priority stands (passMayTier, as the input marks it), only an open one.
      if (tier && !had?.person_chose && !task.person_chose && task.status !== "done" && task.status !== "dropped") task.priority = tier;
      if (!had) p.tasks.push({ ...task, by: "pass" });
    }
    for (const id of l.plans) {
      const pl = plans.get(id);
      if (pl && !p.plans.some((x) => x.short_id === id)) p.plans.push({ ...pl, by: "pass", done: 0, total: 0 });
    }
    const have = new Set(p.tasks.map((t) => sameTitle(t.title)));
    for (const t of l.new_tasks) {
      if (have.has(sameTitle(t.title))) continue;
      have.add(sameTitle(t.title));
      const made: PassTask = { short_id: `pt-${++next_task}`, title: t.title, status: "open", priority: t.critical ? "high" : "medium" };
      tasks.set(made.short_id, made);
      p.tasks.push({ ...made, by: "pass" });
    }
  }
  // Each linked task as it stands now, then the status its critical path gives the priority, against the path it settled at last chunk (its stored counts).
  const pathOf = (ts: PassPriority["tasks"]) => criticalPath(ts.map((t) => ({ priority: t.priority ?? "medium", status: t.status, updated_at: 0 })));
  const settled = new Map(state.priorities.map((p) => [p.short_id, pathOf(p.tasks)]));
  for (const p of byId.values()) {
    p.tasks = p.tasks.map((t) => ({ ...t, ...tasks.get(t.short_id) }));
    const was = settled.get(p.short_id);
    const next = pathStatus({ ...p, critical_done: was?.done, critical_total: was?.total }, pathOf(p.tasks));
    if (next) p.status = next;
  }
  return { priorities: [...byId.values()], next_id, tasks: [...tasks.values()], next_task };
}

/**
 * A chunk's session names both ways. The replay's state names sessions by
 * conversation id, since each passInputs call names them afresh
 * (sessionNames); a chunk's input shows them by its own names, and its plan is
 * stored back by conversation id. A conversation the chunk did not name keeps
 * its id as its name.
 */
export function chunkNames(read: PassInputs) {
  const byConv = new Map(Object.entries(read.conversations).map(([name, id]) => [String(id), name]));
  const toConv = (name: string) => String(read.conversations[name] ?? name);
  const toName = (conv: string) => byConv.get(conv) ?? conv;
  return {
    toConv,
    toName,
    shown: (priorities: PassPriority[]): PassPriority[] => priorities.map((p) => ({ ...p, sessions: p.sessions.map((x) => ({ ...x, id: toName(x.id) })) })),
    stored: (plan: MergePlan): MergePlan => ({
      ...plan,
      sessions: plan.sessions.map((x) => ({ ...x, session: toConv(x.session) })),
      unmap: plan.unmap.map(toConv),
    }),
  };
}

/** The pass from empty over [window_start, window_end] for one person in one workspace, written nowhere. `chunk` caps the sessions one model call reads; `system` replaces the pass's system prompt for this replay, to try a prompt before it ships. */
export const evalPass = internalAction({
  args: { user_id: v.id("users"), workspace: v.string(), window_start: v.number(), window_end: v.number(), chunk: v.optional(v.number()), resume: v.optional(v.any()), system: v.optional(v.string()) },
  handler: async (ctx, args): Promise<EvalResult> => {
    const started = Date.now();
    const now = Math.min(args.window_end + LATE_MARGIN_MS, started);
    let state: EvalState = (args.resume as EvalState | undefined) ?? { cursor_at: args.window_start, priorities: [], tasks: [], next_id: 0 };
    const outputs: EvalChunk[] = [];
    const readIds = new Map<string, string>();
    const omitted: string[] = [];
    let cost_usd = 0;
    const done = (resume?: EvalState): EvalResult => ({
      outputs, priorities: state.priorities, cost_usd, sessions_read: [...readIds].map(([id, title]) => ({ id, title })), omitted, end: state, ...(resume ? { resume } : {}),
    });
    for (;;) {
      if (outputs.length && Date.now() - started > EVAL_CALLS_START_WITHIN_MS) return done(state);
      const read: PassInputs = await ctx.runQuery(inputs.passInputs, { user_id: args.user_id, workspace: args.workspace, now, window_start: state.cursor_at });
      if (!read.input.sessions.length && !read.input.calls.length) {
        if (!read.more || read.read_to <= state.cursor_at) return done();
        state = { ...state, cursor_at: read.read_to };
        continue;
      }
      const names = chunkNames(read);
      const tasks = new Map(state.tasks.map((t) => [t.short_id, t]));
      for (const s of read.input.sessions) for (const t of s.tasks) readTask(tasks, t);
      for (const c of read.input.calls) for (const t of c.tasks ?? []) readTask(tasks, t);
      const plans = new Map((state.plans ?? []).map((pl) => [pl.short_id, pl]));
      for (const s of read.input.sessions) for (const pl of s.plans ?? []) plans.set(pl.short_id, pl);
      // Each linked task as the newest read shows it.
      const priorities = state.priorities.map((p) => ({ ...p, tasks: p.tasks.map((t) => ({ ...t, ...tasks.get(t.short_id) })) }));
      // A calibration run starts from empty: the person's real corrections and session placements name priorities it never made.
      const full: PriorityPassInput = {
        ...read.input,
        priorities: names.shown(priorities),
        // Its tasks as the replay holds them, wherever the input shows them.
        sessions: read.input.sessions.map(({ placed: _p, not_for: _n, ...session }) => ({ ...session, tasks: session.tasks.map((t) => tasks.get(t.short_id) ?? t) })),
        calls: read.input.calls.map((c) => (c.tasks ? { ...c, tasks: c.tasks.map((t) => tasks.get(t.short_id) ?? t) } : c)),
        corrections: [],
      };
      const { input, readTo, left } = runShare(read, full, Math.min(fittingPrefix(full), args.chunk ?? Infinity));
      if (left && readTo <= state.cursor_at) throw new Error(`calibration stuck at cursor ${state.cursor_at}: the next chunk would read the same sessions`);
      for (const s of input.sessions) readIds.set(names.toConv(s.id), s.title);
      const { req, omitted: cut } = priorityPassRequest(input);
      omitted.push(...cut);
      const reply = await runModelCall(
        ctx,
        callScope(args.workspace),
        "grouping",
        { model: req.model, max_tokens: req.max_tokens, system: args.system ?? req.system, prompt: req.prompt, output: "json", output_schema: req.output_schema },
        "Priority pass calibration",
        PASS_TIMEOUT_MS,
        { budgeted: false },
      );
      cost_usd += reply.cost_usd;
      if (!reply.ok) throw new Error(`calibration chunk ${outputs.length + 1} failed: ${reply.error}`);
      const { output, dropped } = parsePriorityPassOutput(reply.json, input);
      if (!output) throw new Error(`calibration chunk ${outputs.length + 1}: unreadable reply: ${dropped.join("; ")}`);
      const plan = mergePriorities(input, output);
      outputs.push({ cursor_at: state.cursor_at, read_to: readTo, sessions: input.sessions.map((s) => names.toConv(s.id)), output, dropped, plan, cost_usd: reply.cost_usd });
      const storedInput = { ...input, sessions: input.sessions.map((x) => ({ ...x, id: names.toConv(x.id) })) };
      state = { ...applyPlanInMemory({ ...state, tasks: [...tasks.values()], plans: [...plans.values()] }, names.stored(plan), storedInput), plans: [...plans.values()], cursor_at: readTo };
      if (!left) return done();
    }
  },
});

/** Who a calibration run is for, by email or user id, and the workspaces they hold: their own and each team's. */
export const evalTargets = internalQuery({
  args: { user: v.string() },
  handler: async (ctx, args): Promise<{ user_id: Id<"users">; workspaces: Array<{ workspace: string; name: string }> }> => {
    const id = ctx.db.normalizeId("users", args.user);
    const user: Doc<"users"> | null = id ? await ctx.db.get(id) : await ctx.db.query("users").withIndex("email", (q: any) => q.eq("email", args.user)).first();
    if (!user) throw new Error(`no user ${args.user}`);
    const memberships: Doc<"team_memberships">[] = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", user._id)).take(MEMBERSHIPS_READ);
    const workspaces = [{ workspace: `user:${user._id}`, name: "personal" }];
    for (const m of memberships) {
      const team: Doc<"teams"> | null = await ctx.db.get(m.team_id);
      if (team) workspaces.push({ workspace: `team:${m.team_id}`, name: team.name });
    }
    return { user_id: user._id, workspaces };
  },
});
