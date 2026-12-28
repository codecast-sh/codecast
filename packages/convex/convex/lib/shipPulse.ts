// Why a Ship run waits, beside what its own row says (deploys.md DP21). `waitFactsOf` rides
// workflow_runs.shippingRuns: its facts change only when someone changes them. `shipPulseCore` reads signs of life
// (sessions, machines, the merge line's asks), rows written every few seconds, so its query is asked once a minute and
// never subscribed to: a subscription would re-run for every viewer on every heartbeat.
import type { Doc, Id } from "../_generated/dataModel";
import { deviceDisplayName, rowHeartbeatAliveAt } from "@codecast/shared/contracts";
import { isArmedInjectTrigger } from "@codecast/shared/contracts/armedTrigger";
import type { ShipAsk, ShipHold, ShipPulse, ShipPulseRun, ShipReview, ShipSession, ShipWake } from "@codecast/shared/contracts/shipStatus";
import { isDeviceOnline } from "../ccAccountsShared";
import { openBlockersOf, taskByRef } from "./taskGraph";
import { canAccessConversation, type LinkReader } from "./access";
import { userMayRead } from "./decisionAccess";
import { sessionSettledWhy } from "./sessionSettle";
import { decisionByShortId } from "./waitWrite";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;

/** How much of the brief a run left its session rides its card: the first words say what it waits for. */
const WAIT_NOTE_MAX = 400;

/** What a run waits on, as its Shipping row carries it: the session a fix station waits on and whether that waits on a
 *  person (the card says so, and links the ask), its place in line, its task's holds, its open card and its review.
 *  `links` is the viewer's: what a task they may not read waits for is part of that task, so its run shows no holds. */
export async function waitFactsOf(ctx: Ctx, userId: Id<"users">, run: Run, task: Doc<"tasks"> | null, links: LinkReader) {
  const w = run.waiting_on_session;
  return {
    waiting_on_session: w ? { node_id: w.node_id, conversation_id: w.conversation_id, since: w.since, ...(w.blocked ? { blocked: true } : {}), note: w.note.slice(0, WAIT_NOTE_MAX) } : null,
    lease_place: run.lease_place ?? null,
    holds: (await links.may("tasks", task)) ? await holdsOf(ctx, userId, task, links) : [],
    ask: await askOf(ctx, userId, run),
    review: reviewOf(run, task),
  };
}

/** What the run's task was made to wait for, still open, for a viewer who may read that task. A blocker of another
 *  workspace, and a blocker or decision this viewer may not read, are named by their id alone. */
async function holdsOf(ctx: Ctx, userId: Id<"users">, task: Doc<"tasks"> | null, links: LinkReader): Promise<ShipHold[]> {
  if (!task || (!task.blocked_by?.length && !task.waits?.length)) return [];
  const out: ShipHold[] = [];
  for (const b of await openBlockersOf(ctx as any, task)) {
    if (b.kind === "task") {
      const on = await taskByRef(ctx as any, b.ref);
      out.push({ kind: "task", ref: b.ref, title: on && on.workspace === task.workspace && (await links.may("tasks", on)) ? on.title : null });
    } else if (b.kind === "decision") {
      const card = await decisionByShortId(ctx as any, b.decision);
      out.push({ kind: "decision", decision: b.decision, since: b.created_at, note: b.note ?? null, card: await cardOf(ctx, userId, card) });
    }
    else if (b.kind === "time") out.push({ kind: "time", at: b.at, since: b.created_at, note: b.note ?? null });
    else out.push({ kind: "pr", repository: b.repository, number: b.pr_number, checks: b.kind === "pr_checks_green", since: b.created_at, note: b.note ?? null });
  }
  return out;
}

/** The decision a run waits on, while it is open and this viewer may read it. */
export const askOf = async (ctx: Ctx, userId: Id<"users">, run: Pick<Run, "gate_decision_id">): Promise<ShipAsk | null> => cardOf(ctx, userId, run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null);

/** The verdict on the run's task, when it was given since the run began: an earlier run's judged another version. */
export const reviewOf = (run: Pick<Run, "created_at">, task: Doc<"tasks"> | null): ShipReview | null =>
  task?.review_verdict && task.review_verdict.at >= run.created_at ? { verdict: task.review_verdict.verdict, at: task.review_verdict.at } : null;

/** Who can answer an open decision: the role holding it, else the people asked. One its readers still have reached
 *  nobody. Null for a viewer who may not read the decision: its id and its people are part of it. */
async function cardOf(ctx: Ctx, userId: Id<"users">, d: Doc<"session_decisions"> | null): Promise<ShipAsk | null> {
  if (!d?.short_id || (d.status !== "pending" && d.status !== "checking")) return null;
  if (!(await userMayRead(ctx as any, userId, d))) return null;
  if (d.status === "checking") return { short_id: d.short_id, asked_at: d.created_at, people: [], checking: true };
  const people: string[] = [];
  const roleId = d.holder?.kind === "role" ? ctx.db.normalizeId("org_roles", d.holder.id) : null;
  const role = roleId ? await ctx.db.get(roleId) : null;
  if (role?.handle) people.push(`@${role.handle}`);
  else {
    const ids = d.holder?.kind === "user" ? [ctx.db.normalizeId("users", d.holder.id)] : d.asked_user_ids ?? [d.user_id];
    for (const id of ids.slice(0, 5)) {
      const u = id ? await ctx.db.get(id) : null;
      if (u?.name) people.push(u.name);
    }
  }
  return { short_id: d.short_id, asked_at: d.created_at, people };
}

/** The first line of what a session says of itself. */
const NOTE_MAX = 200;
/** A session's triggers read for the next one due. */
const TRIGGERS_READ = 50;

/** Whether a session works, is stopped by an error, or rests, and on what. */
async function sessionLife(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">, now: number): Promise<ShipSession> {
  const readable = await canAccessConversation(ctx as any, userId, conv);
  const out: ShipSession = { conversation_id: readable ? String(conv._id) : null, last_active_at: conv.updated_at, running: await isRunning(ctx, conv, now) };
  if (conv.pending_api_error) {
    const resets = (conv.limit_resets ?? []).filter((t) => t > now);
    out.stopped = { kind: conv.pending_api_error_kind ?? "error", since: conv.pending_api_error_at ?? conv.updated_at, resets_at: resets.length ? Math.max(...resets) : null };
  }
  const wake = await wakeOf(ctx, userId, conv, now);
  // What a private session waits on is its own: a viewer who may not read it learns only that something will wake it.
  if (wake) out.wake = readable || wake.kind === "time" || wake.kind === "other" || wake.kind === "session" ? wake : { kind: "other", what: "event" };
  const text = conv.thread_state?.split("\n")[0]?.trim();
  if (readable && text) out.note = { text: text.slice(0, NOTE_MAX), at: conv.thread_state_at ?? conv.updated_at };
  return out;
}

async function isRunning(ctx: Ctx, conv: Doc<"conversations">, now: number): Promise<boolean> {
  if (conv.inbox_killed_at) return false;
  const m = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  return !!m && rowHeartbeatAliveAt(m, now) && m.agent_status !== "stopped" && m.agent_status !== "hibernated";
}

/** What will wake the session: what its pin names, else its next trigger, else the wake codecast stamped on it. */
async function wakeOf(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">, now: number): Promise<ShipWake | null> {
  const w = conv.waiting_on;
  if (w?.kind === "session") {
    const id = ctx.db.normalizeId("conversations", w.ref);
    const on: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
    if (on) return { kind: "session", conversation_id: (await canAccessConversation(ctx as any, userId, on)) ? String(on._id) : null, since: w.at, last_active_at: on.updated_at, running: await isRunning(ctx, on, now), over: !!(await sessionSettledWhy(ctx, on, now)) };
  }
  if (w?.kind === "person") return { kind: "person", who: w.label ?? w.ref, since: w.at, card: await cardOf(ctx, userId, w.decision_id ? await ctx.db.get(w.decision_id) : null) };
  if (w?.kind === "task" || w?.kind === "pr") return { kind: w.kind, ref: w.label ?? w.ref, since: w.at };
  if ((conv.armed_trigger_kind ?? "none") !== "none") {
    const triggers = await ctx.db.query("agent_tasks").withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", conv._id)).order("desc").take(TRIGGERS_READ);
    const armed = triggers.filter((t: any) => isArmedInjectTrigger(t));
    const due = armed.map((t: any) => t.run_at).filter((t: unknown): t is number => typeof t === "number");
    if (due.length) return { kind: "time", due: Math.min(...due) };
    if (armed.length) return { kind: "other", what: "event" };
  }
  if (conv.loop_state?.status === "armed") return { kind: "time", due: conv.loop_state.wakeup_at };
  const kind = conv.parked_wake_kind;
  if (kind === "blocker" || kind === "run" || kind === "worker") return { kind: "other", what: kind };
  return kind === "spawn" || kind === "wait" ? { kind: "other", what: "event" } : null;
}

/** The most runs one answer reads; past it the rest carry no signs of life, which the page says. */
export const PULSE_RUNS = 200;
/** One row per repository; an answer that hit the cap calls no place lost. */
const LEASES_READ = 200;

/** A run's entry on one repository's lease row (repoLeases.ts), null when it is not on it. */
function onLine(lease: Doc<"repo_leases">, runId: string, now: number): ShipPulseRun["line"] | null {
  const held = !!lease.token && lease.expires_at > now;
  if (held && lease.holder_run_id === runId) return { state: "holds", progress_at: lease.progress_at ?? null };
  const waiters = lease.waiters ?? [];
  const mine = waiters.find((w) => w.run_id === runId);
  return mine ? { state: "waits", of: waiters.length + (held ? 1 : 0), asked_at: mine.seen_at, parked_until: mine.parked_until ?? null } : null;
}

/**
 * Signs of life for a workspace's running Ship runs (the caller has checked access): the session at each one's station,
 * its machine and its place in the merge line. A line spans workspaces, so only this
 * workspace's runs are named; the rest count in `of` alone.
 */
export async function shipPulseCore(
  ctx: Ctx,
  userId: Id<"users">,
  runs: ReadonlyArray<Run>,
  stationOf: (ref: string, run: Run) => Promise<Doc<"conversations"> | null>,
  now: number,
): Promise<ShipPulse> {
  const leases: Doc<"repo_leases">[] = await ctx.db.query("repo_leases").take(LEASES_READ);
  const machines = new Map<string, Promise<ShipPulseRun["machine"]>>();
  const machineOf = (run: Run) => {
    if (!run.runner_device) return Promise.resolve(undefined);
    const key = `${run.user_id}:${run.runner_device}`;
    if (!machines.has(key)) machines.set(key, (async () => {
      const d = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", run.user_id).eq("device_id", run.runner_device)).first();
      return d ? { name: deviceDisplayName(d), online: isDeviceOnline(d, now), last_seen: d.last_seen } : undefined;
    })());
    return machines.get(key)!;
  };
  const out: ShipPulseRun[] = [];
  for (const run of runs.slice(0, PULSE_RUNS)) {
    const row: ShipPulseRun = { run_id: String(run._id) };
    const at = run.node_statuses.find((n) => n.node_id === run.current_node_id && n.status === "running");
    // A fix is the work of the session it was sent to, whatever session the station itself has.
    const ref = run.waiting_on_session?.conversation_id ?? at?.session_id;
    const session = ref ? await stationOf(ref, run) : null;
    if (session) row.session = await sessionLife(ctx, userId, session, now);
    const machine = await machineOf(run);
    if (machine) row.machine = machine;
    const lease = leases.find((l) => onLine(l, String(run._id), now));
    if (lease) {
      row.line = onLine(lease, String(run._id), now)!;
    } else if (run.lease_place && leases.length < LEASES_READ) row.line = { state: "gone" };
    out.push(row);
  }
  return { at: now, runs: out };
}
