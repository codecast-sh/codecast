// The call listener (design doc pl-1202): for a person in the priority-sessions
// rollout it replaces the priorities pass. When a call's summary lands
// (lib/priorityAfterCall), once per call and person, one Sonnet call per such person on the call runs
// Prompt 3 (lib/priorityListener.ts) over their priorities and the call's
// transcript, and its reply is written here: routed passages become notes to
// the priorities' sessions (tellPriority, kind listener), a result they took
// on becomes a priority whose session starts from those passages, ranks are
// written (a declaration in their own words as their placement, everything
// else held to their placed pairs), and a merge goes on a priority card they
// answer. Each call is a priority_pass_runs row, so its cost counts against
// the pass's daily ceiling (PRIORITY_PASS_DAILY_USD) and shows where a pass's
// does.

import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { PriorityCardGroup, PriorityChange } from "@codecast/shared/contracts/priorityCard";
import { effectivePriorityOrder } from "@codecast/shared/contracts/priorities";
import { runModelCall } from "./modelCalls";
import { activeGroup } from "./lib/priorityGroup";
import { inRollout } from "./lib/prioritySessionGate";
import { passOn } from "./lib/priorityPassSchedule";
import { sessionVisibility, type SessionVisibility } from "./lib/prioritySessionVisibility";
import { lineSpeakerNames } from "./lib/callSpeakers";
import { dropDeclined, type CardDraft } from "./lib/priorityCardPass";
import {
  LISTENER_LINES, LISTENER_MAX_TOKENS, LISTENER_MODEL, LISTENER_SCHEMA, PRIORITY_LISTENER_SYSTEM,
  listenerPriorities, listenerPrompt, parseListenerOutput, passagesOf, proposeRanks,
  type ListenerInput, type ListenerOutput,
} from "./lib/priorityListener";
import { RESERVATION_TTL_MS, cursorFor, cursorState } from "./priorityPassInputs";
import { callSegments, listenerReadsCall, passReadsCall, teamWideCall } from "./priorityCallReads";
import { PASS_TIMEOUT_MS, PRIORITY_PASS_DAILY_USD, callScope, runsOfDay } from "./priorityPassRun";
import { declinedMergesFor, openCards, postPriorityCard } from "./priorityCardPost";
import { tellPriority } from "./prioritySessions";
import { doCreate } from "./priorityCreate";
import { doMove } from "./priorityWrite";

// Codegen catches up on the next push.
const self = (internal as any).priorityListener;
const passRun = (internal as any).priorityPassRun;

type Priority = Doc<"priorities">;
type Counts = { created: number; updated: number; merged: number; mapped_sessions: number };
const NO_COUNTS: Counts = { created: 0, updated: 0, merged: 0, mapped_sessions: 0 };
/** What a note from a call the team cannot read tells a public priority's session. */
export const PRIVATE_CALL_NOTE = "This call was private (a DM call or a private huddle). Your teammates can read this priority's title, summary and done condition, so write nothing from this call into them; keep what it said in this session.";
/** The most of a reply's drops its run row keeps. */
const DROPPED_KEPT = 30;

export type ListenResult = { status: "ok" | "error" | "skipped"; reason?: string; cost_usd?: number; dropped?: string[] };

type ListenGate =
  | { on: false; reason: string }
  | { on: true; workspace: string; cursor_at: number; budgeted: boolean; input: ListenerInput };

/**
 * The listener's rule for one person and one call: "off" when it is not on
 * for them in the call's team (not in the rollout there, or not a member, or
 * an agent account), else whether it reads the call (listenerReadsCall, DM
 * calls and private huddles they were on included). The one
 * rule listenInputs and callWait share.
 */
export async function listenerReads(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, t: Doc<"transcripts">): Promise<"off" | "reads" | "skips"> {
  const workspace = `team:${t.team_id}`;
  if (!(await inRollout(ctx, userId, workspace)) || !(await passOn(ctx, userId, workspace))) return "off";
  return (await listenerReadsCall(ctx, vis, userId, t)) ? "reads" : "skips";
}

/** A listener run that has not shown up this long after the call's summary landed is not coming: the job failed or skipped. */
export const LISTEN_GRACE_MS = 30 * 60_000;
/** A wait with no clock on it: it ends when a row changes (the summary lands, the run settles, a pass reads past the call). */
export const WAIT_OPEN = Number.MAX_SAFE_INTEGER;

/** When a call's final summary landed, and whether it holds anything to read (setSummary schedules the listener and the pass only then). */
const landedWithContent = (t: Doc<"transcripts">): number | null =>
  t.summary_status === "done" && (t.summary?.trim() || t.action_items?.length) ? t.summary_at ?? t.ended_at ?? t.started_at : null;

/**
 * Until when a call is still on its way to a person's priorities, or null when
 * it is not: the calls board's spinner and the /priorities live line. For a
 * person the listener is on for: a call it reads, while the summary is being
 * written, or once it landed while their listener run for the call is
 * running (until RESERVATION_TTL_MS after it started), or missing and the summary landed under LISTEN_GRACE_MS ago. For
 * everyone else: a call their pass reads, while the summary is being written
 * or once it landed past their pass's cursor. `run` is their listener run row
 * for the call, when the caller has read it.
 */
export async function callWait(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, t: Doc<"transcripts">, run?: Doc<"priority_pass_runs"> | null): Promise<number | null> {
  if (t.summary_status !== "pending" && t.summary_status !== "done") return null;
  const landed = landedWithContent(t);
  if (t.summary_status === "done" && landed === null) return null;
  const listener = await listenerReads(ctx, vis, userId, t);
  if (listener === "skips") return null;
  if (listener === "reads") {
    // Its run settles it for good: the listener runs once per call and person, however often the summary lands again.
    const row = run !== undefined ? run : await listenerRun(ctx, userId, t._id);
    // A run still "running" past the reservation TTL died partway through: nothing settles the row (the listener has no abandon sweep), so it stops waiting then.
    if (row) return row.status === "running" ? row.started_at + RESERVATION_TTL_MS : null;
    return t.summary_status === "pending" ? WAIT_OPEN : landed! + LISTEN_GRACE_MS;
  }
  const workspace = `team:${t.team_id}`;
  if (!(await passOn(ctx, userId, workspace)) || !(await passReadsCall(ctx, vis, userId, t))) return null;
  const state = await cursorState(ctx, userId, workspace);
  if (!state) return null;
  return t.summary_status === "pending" || landed! > state.cursor_at ? WAIT_OPEN : null;
}

/** The person's listener run for a call, if it ran (one per call and person). */
export const listenerRun = (ctx: { db: any }, userId: Id<"users">, transcriptId: Id<"transcripts">): Promise<Doc<"priority_pass_runs"> | null> =>
  ctx.db.query("priority_pass_runs").withIndex("by_transcript_user", (q: any) => q.eq("transcript_id", transcriptId).eq("user_id", userId)).first();

/**
 * What the listener reads for one person and one call, or why it does not
 * run: the person in the rollout in the call's team (and a member there, not
 * an agent account), a call the listener reads for them (listenerReads:
 * a DM call or a private huddle they were on included), and a transcript with lines.
 */
export const listenInputs = internalQuery({
  args: { user_id: v.id("users"), transcript_id: v.id("transcripts") },
  handler: async (ctx, args): Promise<ListenGate> => {
    const t: Doc<"transcripts"> | null = await ctx.db.get(args.transcript_id);
    if (!t?.team_id) return { on: false, reason: "no such team call" };
    const workspace = `team:${t.team_id}`;
    const gate = await listenerReads(ctx, sessionVisibility(ctx), args.user_id, t);
    if (gate === "off") return { on: false, reason: "the listener is not on for this person here" };
    if (gate === "skips") return { on: false, reason: "the call is not one the listener reads for this person" };
    const me = String(args.user_id);
    const { segments, isMine } = await callSegments(ctx, t, me);
    const nameOf = await lineSpeakerNames(ctx, t);
    const callId = t.short_id ?? String(t._id);
    const lines = segments
      .filter((s) => s.text.trim())
      .slice(0, LISTENER_LINES)
      .map((s) => ({ id: `${callId}:${s.seq}`, speaker: nameOf(s) || "Someone", mine: isMine(s), text: s.text.trim() }));
    if (!lines.length) return { on: false, reason: "the call has no lines" };
    const group = await activeGroup(ctx, args.user_id, workspace);
    const standing = new Map<string, string | undefined>();
    for (const p of group) {
      const conv: Doc<"conversations"> | null = p.session_id ? await ctx.db.get(p.session_id) : null;
      standing.set(String(p._id), conv?.thread_state);
    }
    const person: Doc<"users"> | null = await ctx.db.get(args.user_id);
    const budget = await ctx.db.query("team_budgets").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).first();
    return {
      on: true, workspace, cursor_at: await cursorFor(ctx, args.user_id, workspace, Date.now()), budgeted: (budget?.cap_usd ?? 0) > 0,
      input: {
        person: person?.name?.trim() || "the person",
        call: { id: callId, title: t.title ?? "Call" },
        priorities: listenerPriorities(group, (p) => standing.get(String(p._id))),
        lines,
      },
    };
  },
});

/**
 * Holds a run row for one listener call before it pays, keyed on the call and
 * the person: a call the listener already ran on for them (any run row, a
 * skip included) is refused without a row, however often its summary lands
 * again (a recording attached later sends it back to pending). Refused, and
 * recorded, once the person's runs here (passes and listener calls, outside a
 * first catch-up) cost PRIORITY_PASS_DAILY_USD in the last day. Two calls
 * ending together both listen: no other run holds the pair.
 */
export const reserveListen = internalMutation({
  args: { user_id: v.id("users"), workspace: v.string(), started_at: v.number(), cursor_at: v.number(), model: v.string(), transcript_id: v.id("transcripts") },
  handler: async (ctx, args): Promise<{ run_id: Id<"priority_pass_runs"> } | { refused: string }> => {
    if (await listenerRun(ctx, args.user_id, args.transcript_id)) return { refused: "the listener already ran on this call for this person" };
    const spent = (await runsOfDay(ctx, args.user_id, args.workspace, args.started_at)).filter((r) => !r.catch_up).reduce((sum, r) => sum + (r.cost_usd ?? 0), 0);
    if (spent >= PRIORITY_PASS_DAILY_USD) {
      await ctx.db.insert("priority_pass_runs", { ...args, finished_at: args.started_at, status: "skipped", error: "daily ceiling", counts: NO_COUNTS });
      return { refused: `Priorities spent today's $${PRIORITY_PASS_DAILY_USD.toFixed(2)} here; the listener skipped this call.` };
    }
    return { run_id: await ctx.db.insert("priority_pass_runs", { ...args, finished_at: args.started_at, status: "running", counts: NO_COUNTS }) };
  },
});

/** One of the person's priorities in the workspace by short id, not merged away. */
async function mine(ctx: { db: any }, userId: Id<"users">, workspace: string, shortId: string): Promise<Priority | null> {
  const p: Priority | null = await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId)).first();
  return p && String(p.user_id) === String(userId) && p.workspace === workspace && p.status !== "merged" ? p : null;
}

/** The call line a note names: one line (`cl-42:15`), or the span its lines cover (`cl-42:15-21`), which renders as that excerpt. */
export function callLineOf(lines: readonly string[]): string | undefined {
  const parsed = lines.map((l) => /^(.*):(\d+)$/.exec(l)).filter((m): m is RegExpExecArray => !!m);
  if (!parsed.length) return undefined;
  const seqs = parsed.map((m) => Number(m[2]));
  const lo = Math.min(...seqs), hi = Math.max(...seqs);
  return lo === hi ? `${parsed[0][1]}:${lo}` : `${parsed[0][1]}:${lo}-${hi}`;
}

/**
 * Writes one listener reply for the person, against their rows as they are
 * now, and settles its run row: routes as notes (tellPriority, source
 * listener, the call line stamped here), starts as new priorities with their
 * passages (doCreate starts the session), declared ranks as the person's
 * placements (doMove), every other rank held to their placed pairs
 * (proposeRanks), and merges on a priority card (postPriorityCard), nothing
 * merged until they accept it. A person who left the rollout since gets
 * nothing written.
 */
export const applyListen = internalMutation({
  args: {
    user_id: v.id("users"), workspace: v.string(), started_at: v.number(), cursor_at: v.number(), model: v.string(), cost_usd: v.optional(v.number()),
    run_id: v.id("priority_pass_runs"), input: v.any(), output: v.any(), dropped: v.array(v.string()), transcript_id: v.id("transcripts"),
  },
  handler: async (ctx, args): Promise<{ counts: Counts; dropped: string[] }> => {
    const { user_id, workspace } = args;
    const input = args.input as ListenerInput;
    const output = args.output as ListenerOutput;
    const dropped = [...args.dropped];
    const now = Date.now();
    const settle = async (status: "ok" | "skipped", counts: Counts, error?: string) =>
      ctx.db.patch(args.run_id, { status, counts, cost_usd: args.cost_usd, finished_at: Date.now(), ...(error ? { error } : {}), ...(dropped.length ? { dropped: dropped.slice(0, DROPPED_KEPT).map((d) => d.slice(0, 300)) } : {}) });
    if (!(await inRollout(ctx, user_id, workspace))) {
      await settle("skipped", NO_COUNTS, "the listener is off for this person now");
      return { counts: NO_COUNTS, dropped };
    }
    const counts: Counts = { ...NO_COUNTS };
    const noted = new Set<string>();
    const header = `From the call ${input.call.id}, "${input.call.title}":`;
    // A call the team cannot read (a DM call, a private huddle): what it starts is private, and a public priority it
    // routes to hears it with a warning, since its title, summary and done condition are its owner's teammates' to read.
    const call: Doc<"transcripts"> | null = await ctx.db.get(args.transcript_id);
    const privateCall = !call || !(await teamWideCall(ctx, sessionVisibility(ctx), call));
    const privateNote = (p: Priority) => (privateCall && !p.private ? `\n\n${PRIVATE_CALL_NOTE}` : "");

    for (const r of output.route) {
      const p = await mine(ctx, user_id, workspace, r.priority);
      if (!p) { dropped.push(`route ${r.priority}: no longer one of theirs`); continue; }
      const res = await tellPriority(ctx, p, { text: `${header}\n\n${passagesOf(r.lines, input)}${privateNote(p)}`, wake: r.wake, source: { kind: "listener", call_line: callLineOf(r.lines), transcript_id: args.transcript_id }, now });
      if ("error" in res) dropped.push(`route ${r.priority}: ${res.error}`);
      else { counts.updated++; noted.add(p.short_id); }
    }

    const started = new Map<string, string>();
    for (const s of output.start) {
      const res = await doCreate(ctx, user_id, { workspace, title: s.title, from_call: input.call.id, passages: `${header}\n\n${passagesOf(s.lines, input)}`, ...(privateCall ? { private: true } : {}) });
      if ("error" in res) { dropped.push(`start "${s.title}": ${res.error}`); continue; }
      started.set(s.title.toLowerCase(), res.short_id);
      counts.created++;
    }
    const idOf = (named: string) => started.get(named.toLowerCase()) ?? named;

    // Declarations first, each the person's newest placement; then the listener's own proposals, held to the placed pairs as they then stand.
    for (const r of output.rank.filter((x) => x.declared)) {
      const res = await doMove(ctx, user_id, idOf(r.priority), r.position);
      if ("error" in res) dropped.push(`rank ${r.priority}: ${res.error}`);
    }
    const proposals = output.rank.filter((x) => !x.declared).map((r) => ({ priority: idOf(r.priority), position: r.position }));
    if (proposals.length) {
      const group = await activeGroup(ctx, user_id, workspace);
      const ranked = proposeRanks(group, proposals);
      dropped.push(...ranked.dropped);
      for (const w of ranked.writes) {
        const row = group.find((p) => p.short_id === w.short_id);
        if (row) await ctx.db.patch(row._id, { ai_rank: w.ai_rank, updated_at: now });
      }
    }

    await settle("ok", counts);
    await ctx.db.patch(args.run_id, { listened: { noted: [...noted], started: [...started.values()] } });
    if (output.merge.length) {
      const draft = await mergeDraft(ctx, user_id, workspace, output.merge, input, dropped);
      if (draft.changes.length) {
        const posted = await postPriorityCard(ctx, { user_id, workspace, run_id: args.run_id, cost_usd: args.cost_usd, from: args.cursor_at, to: args.cursor_at, created: {} }, draft, now, await openCards(ctx, user_id, workspace));
        if (posted && "skipped" in posted) await ctx.db.patch(args.run_id, { error: posted.skipped });
      }
    }
    return { counts, dropped };
  },
});

/**
 * The card's merges: each pair as the absorbed priority (the lower ranked of
 * the two) into the survivor, its passages as evidence; a merge the person
 * declined before is left off (dropDeclined).
 */
async function mergeDraft(ctx: { db: any }, userId: Id<"users">, workspace: string, merges: ListenerOutput["merge"], input: ListenerInput, dropped: string[]): Promise<CardDraft> {
  const order = effectivePriorityOrder(await activeGroup(ctx, userId, workspace));
  const rankOf = (id: string) => { const i = order.findIndex((p) => p.short_id === id); return i < 0 ? null : i + 1; };
  const changes: PriorityChange[] = [];
  const groups: PriorityCardGroup[] = [];
  const lineAt = new Map(input.lines.map((l) => [l.id, l]));
  for (const m of merges) {
    const a = await mine(ctx, userId, workspace, m.a);
    const b = await mine(ctx, userId, workspace, m.b);
    if (!a || !b) { dropped.push(`merge ${m.a} ${m.b}: not both still theirs`); continue; }
    const [into, gone] = (rankOf(a.short_id) ?? Infinity) <= (rankOf(b.short_id) ?? Infinity) ? [a, b] : [b, a];
    const change: PriorityChange = {
      id: `c${changes.length + 1}`, kind: "merge", priority: into.short_id, target: gone.short_id, from: gone.title,
      evidence: m.lines.map((id) => lineAt.get(id)).filter((l): l is NonNullable<typeof l> => !!l).map((l) => ({ kind: "event" as const, text: `${l.speaker}: ${l.text}`, ref: l.id })),
    };
    changes.push(change);
    const group = groups.find((g) => g.priority === into.short_id);
    if (group) group.changes.push(change.id);
    else groups.push({ priority: into.short_id, rank: rankOf(into.short_id), title: into.title, changes: [change.id] });
  }
  return dropDeclined({ changes, groups, typed: [], sessions: 0, calls: 1 }, await declinedMergesFor(ctx, userId, workspace));
}

/**
 * One listener call for one person and one call (scheduled by
 * lib/priorityAfterCall when the call's summary lands). Skips, without a
 * row, when the listener is not on for them, the call has no lines or it
 * already ran on this call for them (reserveListen); past the
 * day's ceiling it records the skip; a failed call or write records an error
 * with what it cost.
 */
export const listen = internalAction({
  args: { user_id: v.id("users"), transcript_id: v.id("transcripts") },
  handler: async (ctx, args): Promise<ListenResult> => {
    const gate: ListenGate = await ctx.runQuery(self.listenInputs, args);
    if (!gate.on) return { status: "skipped", reason: gate.reason };
    const started_at = Date.now();
    const base = { user_id: args.user_id, workspace: gate.workspace, started_at, cursor_at: gate.cursor_at, model: LISTENER_MODEL };
    const held: { run_id: Id<"priority_pass_runs"> } | { refused: string } = await ctx.runMutation(self.reserveListen, { ...base, transcript_id: args.transcript_id });
    if ("refused" in held) return { status: "skipped", reason: held.refused };
    const spec = { model: LISTENER_MODEL, max_tokens: LISTENER_MAX_TOKENS, system: PRIORITY_LISTENER_SYSTEM, prompt: listenerPrompt(gate.input), output: "json" as const, output_schema: LISTENER_SCHEMA as unknown as Record<string, unknown> };
    const reply = await runModelCall(ctx, callScope(gate.workspace), "grouping", spec, "Priorities listener", PASS_TIMEOUT_MS, { budgeted: gate.budgeted });
    const fail = async (error: string): Promise<ListenResult> => {
      await ctx.runMutation(passRun.recordRun, { ...base, run_id: held.run_id, cost_usd: reply.cost_usd, status: "error", error: error.slice(0, 500) });
      return { status: "error", reason: error, cost_usd: reply.cost_usd };
    };
    if (!reply.ok) return fail(reply.reason === "budget" ? `budget: ${reply.error}` : reply.error);
    const { output, dropped } = parseListenerOutput(reply.json, gate.input);
    try {
      const res: { counts: Counts; dropped: string[] } = await ctx.runMutation(self.applyListen, { ...base, transcript_id: args.transcript_id, run_id: held.run_id, cost_usd: reply.cost_usd, input: gate.input, output, dropped });
      return { status: "ok", cost_usd: reply.cost_usd, dropped: res.dropped };
    } catch (e) {
      return fail(`writing the listener's reply failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  },
});
