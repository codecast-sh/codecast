// Priority sessions (design doc pl-1202): one long-running session per
// priority, for owners on the `priority_sessions` experiment where priorities
// are on. Here: the gate, the spawn primitive (ensurePrioritySession), the
// one channel (tellPriority, behind `cast priorities tell` and the internal
// entry the listener and settleStatus call), and what `show` tells the owner
// of its session and notes.

import { v } from "convex/values";
import { isBelowMinimum } from "@platform/flags";
import { effectivePriorityOrder, isOpenPriority, type PriorityNoteOut, type PrioritySessionInfo, type PrioritySpend } from "@codecast/shared/contracts/priorities";
import { deviceWakesOnUse, formatSessionMessage, isReservedDevice } from "@codecast/shared/contracts";
import { internalMutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { prioritySessionsOn } from "./lib/prioritySessionGate";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { insertPriorityNote, listPriorityNotes, type PriorityNoteSource } from "./lib/priorityNotes";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { fillBrief, fillMigration } from "./lib/prioritySessionBrief";
import { priorityOfOwnSession } from "./lib/prioritySessionRow";
import { prioritySessionTitle } from "./lib/prioritySessionTitle";
import { prioritySpendFor } from "./lib/prioritySpend";
import { isTeamOwnedConversation, recordViewerTriage } from "./lib/viewerTriage";
import { cancelTasksOriginatingFrom } from "./lib/agentTaskRows";
import { activeGroup } from "./lib/priorityGroup";
import { classifyNamedWorkState, killConversation } from "./conversations";
import { sessionMover } from "./priorityPassSessions";
import { pickFailoverHost } from "./roleFailover";
import { getSystemConfig } from "./systemConfig";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { PRIVATE_LOCK } from "./privacy";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { spawnSessionCore } from "./spawn";
import { resolveDeviceSelector } from "./lib/deviceSelector";
import { cancelQueuedMessagesOnKill, enqueuePendingMessage } from "./pendingMessages";
import { findConversationByAnyRef, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { nestParentIdOf } from "./ccAccountsShared";
import { internal } from "./_generated/api";

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type Conv = Doc<"conversations">;

/** The model every priority session runs on. */
export const PRIORITY_SESSION_MODEL = "opus";

/** A session that will not run again: gone, killed, ended or completed. One parked on a usage limit or an offline host is none of these. */
export function sessionDead(c: Pick<Conv, "inbox_killed_at" | "ended_at" | "status"> | null): boolean {
  return !c || c.inbox_killed_at != null || c.ended_at != null || c.status === "completed";
}

/** Only an open priority (active or evaluating) that is not asleep gets a session; a note to any other waits until it is restored. */
export function prioritySpawnable(p: Pick<Priority, "status" | "snoozed_until">, now: number): boolean {
  return isOpenPriority(p) && !(p.snoozed_until != null && p.snoozed_until > now);
}

/**
 * The owner's machine for a priority session: the one they named (setHost),
 * reserved or not, while it is still theirs; else the healthiest wake-on-use
 * host the way a role's failover picks one (pickFailoverHost); else their most
 * recently seen wake-on-use host, offline, so the start queues for it; null
 * when they have none.
 */
export async function alwaysOnHost(ctx: Ctx, owner: Id<"users">, now: number): Promise<string | null> {
  const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", owner)).collect();
  const named = (await ctx.db.get(owner))?.priority_session_device_id;
  if (named && devices.some((d) => d.device_id === named)) return named;
  const minCliVersion = await getSystemConfig(ctx as any, "min_cli_version");
  const healthy = pickFailoverHost(devices as any[], "", { now, minCliVersion });
  if (healthy) return healthy.device_id;
  const asleep = devices
    .filter((d: any) => deviceWakesOnUse(d) && !isReservedDevice(d) && !(d.cli_version && isBelowMinimum(d.cli_version, minCliVersion)))
    .sort((a: any, b: any) => b.last_seen - a.last_seen);
  return asleep[0]?.device_id ?? null;
}

/** Why the session was started, for the brief's {origin}. */
function originOf(p: Priority, respawn: boolean, person: string): string {
  if (respawn) return `its earlier session ended, so this one takes it over from where its plan left it. ${p.plan_id ? "Its plan's body, below, is your memory." : "It has no plan yet."}`;
  if (p.from_call) return "the listener started it from a call.";
  return `${person} created it.`;
}

/** Why a session was started, said by its caller; a function gets the owner's name. */
export type Origin = string | ((person: string) => string);

/** The owner's name as the prompts say it. */
async function personOf(ctx: Ctx, p: Pick<Priority, "user_id">): Promise<string> {
  const owner: Doc<"users"> | null = await ctx.db.get(p.user_id);
  return owner?.name?.trim() || "the person";
}

/** The body of a priority's spine plan, or null when it has none. */
async function planBodyOf(ctx: Ctx, p: Priority): Promise<{ short_id: string; body: string } | null> {
  const plan: Doc<"plans"> | null = p.plan_id ? await ctx.db.get(p.plan_id) : null;
  const doc: Doc<"docs"> | null = plan?.doc_id ? await ctx.db.get(plan.doc_id) : null;
  const body = doc?.content?.trim();
  return plan && body ? { short_id: plan.short_id, body } : null;
}

/** How long ago, said plainly: "3 days", "5 weeks", "4 months". */
export function ageLabel(ms: number): string {
  const days = Math.max(1, Math.round(ms / 86_400_000));
  const n = (k: number, unit: string) => `${k} ${unit}${k === 1 ? "" : "s"}`;
  return days < 14 ? n(days, "day") : days < 60 ? n(Math.round(days / 7), "week") : n(Math.round(days / 30), "month");
}

/**
 * The brief (Prompt 1), filled, with the spine plan's body after it as the
 * session's memory; for `migrating`, the migration message (Prompt 2) right
 * after it.
 */
async function briefFor(ctx: Ctx, p: Priority, origin: Origin | undefined, respawn: boolean, migrating: boolean, now: number): Promise<string> {
  const person = await personOf(ctx, p);
  const why = typeof origin === "function" ? origin(person) : origin;
  const brief = fillBrief({ person, title: p.title, id: p.short_id, origin: why ?? originOf(p, respawn, person) });
  const plan = await planBodyOf(ctx, p);
  const withMemory = plan ? `${brief}\n\n---\n\n# Your memory: the body of its plan ${plan.short_id}\n\n${plan.body}` : brief;
  return migrating ? `${withMemory}\n\n---\n\n${fillMigration({ person, title: p.title, age: ageLabel(now - p.first_seen_at) })}` : withMemory;
}

/** Work already filed under a priority: a session on it, or a task linked to it. */
async function hasFiledWork(ctx: Ctx, p: Priority): Promise<boolean> {
  if ((p.refs ?? []).some((r) => r.kind === "task")) return true;
  return !!(await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", p._id)).first());
}

export type EnsuredSession =
  | { state: "off" }
  | { state: "waits" }
  | { state: "running"; conversation_id: Id<"conversations"> }
  | { state: "spawned"; conversation_id: Id<"conversations">; short_id: string };

/**
 * Make sure a priority whose owner is in the rollout has a live session. One
 * that runs (parked or offline included) stays; one that is unset, gone,
 * killed or ended is replaced by a new one for an open priority that is not
 * asleep: persistent, private to its owner, Claude on Opus on their
 * always-on host, filed under the priority at the person's strength, its
 * brief its first message, and stashed out of the inbox (stashHidden) until
 * it asks for its person. A set-aside, sleeping, done or merged priority gets
 * none ("waits").
 */
export async function ensurePrioritySession(ctx: any, priorityId: Id<"priorities">, opts: { origin?: Origin; now?: number } = {}): Promise<EnsuredSession> {
  const now = opts.now ?? Date.now();
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p || !(await prioritySessionsOn(ctx, p))) return { state: "off" };
  const prior: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  if (prior && !sessionDead(prior)) return { state: "running", conversation_id: prior._id };
  if (!prioritySpawnable(p, now)) return { state: "waits" };

  const ws = parseWorkspaceKey(p.workspace);
  const device = await alwaysOnHost(ctx, p.user_id, now);
  // Its first session ever, while work is already filed under it (the flag turning on, or a restore of one that
  // predates priority sessions): the migration message follows the brief. A respawn after a kill never gets it, nor
  // one after a delete, which clears session_id but stamps session_deleted_at (and a spine plan only a session makes).
  const respawn = !!p.session_id || p.session_deleted_at != null || !!p.plan_id;
  const migrating = !respawn && (await hasFiledWork(ctx, p));
  const { conversationId, shortId } = await spawnSessionCore(ctx, p.user_id, {
    agentType: "claude_code",
    model: PRIORITY_SESSION_MODEL,
    title: prioritySessionTitle(p.title),
    prompt: await briefFor(ctx, p, opts.origin, respawn, migrating, now),
    targetDeviceId: device,
    queueable: true,
    // It needs no checkout, and its owner's always-on host is often a remote one.
    homeOk: true,
    privacy: { team_id: ws?.type === "team" ? ws.teamId : undefined, ...PRIVATE_LOCK },
  });
  await ctx.db.patch(conversationId, { persistent: true });
  await stashHidden(ctx, p.user_id, conversationId, now);
  const conv: Conv = await ctx.db.get(conversationId);
  // The person's strength: the classifier and the pass never move it.
  const { move, recount } = sessionMover(ctx);
  await move(conv, p._id, "person", (await sessionVisibility(ctx).workspaceOf(conv)) !== p.workspace);
  await recount();
  await ctx.db.patch(p._id, { session_id: conversationId, session_deleted_at: undefined });
  return { state: "spawned", conversation_id: conversationId, short_id: shortId };
}

/**
 * A priority session lives out of its person's inbox: stashed the way `cast
 * stash` does, hidden so machine wakes leave it stashed (a team-owned session
 * on its owner's own triage row). It comes back only when it asks: a blocked
 * pin, a needs-attention run, a stall (performSetThreadState pinHideFields,
 * restoreToInbox).
 */
async function stashHidden(ctx: any, owner: Id<"users">, conversationId: Id<"conversations">, now: number): Promise<void> {
  const stash = { inbox_stashed_at: now, inbox_stash_hidden: true };
  if (await isTeamOwnedConversation(ctx, conversationId)) await recordViewerTriage(ctx, owner, conversationId, stash);
  else await ctx.db.patch(conversationId, stash);
}

/**
 * Deploy alias (ct-111523): the spend cap that scheduled these is gone, but
 * prod holds jobs scheduled before it went. Each now just makes sure the
 * priority has its session. Delete after the next CLI release.
 */
export const spawnCapHeld = internalMutation({
  args: { priority_id: v.id("priorities"), origin: v.optional(v.string()) },
  handler: async (ctx, args) => (await ensurePrioritySession(ctx, args.priority_id, { origin: args.origin })).state,
});

export type AdoptOut = { priority: string; conversation: string; adopted: boolean; already: boolean; dry_run: boolean } | { error: string };

/**
 * Make a session someone started by hand the priority's own session, for a
 * rollout owner's priority with no live session: its session_id points at it,
 * and it is filed under the priority at the person's strength, persistent and
 * private to its owner, as a spawned one is (ensurePrioritySession). Nothing
 * is sent: it is already running, so no brief and no migration message, and
 * the migration skips a priority that has a session. Refuses a conversation
 * the owner does not own, one that is dead, and one that is another
 * priority's own session. A dry run unless `apply`; adopting the session it already has
 * changes nothing. Run by hand after deploy.
 */
export const adoptPrioritySession = internalMutation({
  args: { priority: v.string(), conversation: v.string(), apply: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<AdoptOut> => {
    const p: Priority | null = await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", args.priority.trim().toLowerCase())).first();
    if (!p) return { error: `no priority ${args.priority}` };
    if (!(await prioritySessionsOn(ctx, p))) return { error: `priority sessions are not on for ${p.short_id}'s owner` };
    const conv = (await findConversationByAnyRef(ctx, args.conversation.trim(), p.user_id)) as Conv | null;
    if (!conv) return { error: `${args.conversation} is not a session ${p.short_id}'s owner owns` };
    if (sessionDead(conv)) return { error: `${args.conversation} has ended; it cannot hold ${p.short_id}` };
    const holds = await priorityOfOwnSession(ctx, conv);
    if (holds && String(holds._id) !== String(p._id)) return { error: `${args.conversation} is ${holds.short_id}'s own session; it cannot hold ${p.short_id} too` };
    const out = { priority: p.short_id, conversation: conv.short_id ?? String(conv._id), dry_run: !args.apply };
    const prior: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
    if (prior && String(prior._id) === String(conv._id) && conv.priority_id === p._id && conv.priority_set_by === "person") return { ...out, adopted: false, already: true };
    if (prior && !sessionDead(prior) && String(prior._id) !== String(conv._id)) return { error: `${p.short_id} already has a live session, ${prior.short_id ?? prior._id}` };
    if (!args.apply) return { ...out, adopted: false, already: false };
    const { move, recount } = sessionMover(ctx);
    await move(conv, p._id, "person", (await sessionVisibility(ctx).workspaceOf(conv)) !== p.workspace);
    await recount();
    await ctx.db.patch(conv._id, { persistent: true });
    await patchConversationVisibility(ctx, conv, PRIVATE_LOCK);
    await ctx.db.patch(p._id, { session_id: conv._id, session_deleted_at: undefined });
    return { ...out, adopted: true, already: false };
  },
});

/**
 * Name the machine a person's priority sessions start on (alwaysOnHost), by
 * device id, label or name; `device: null` hands the choice back to the
 * always-on pick. Sessions already running stay where they are. Run by hand
 * (packages/convex/run.sh), a dry run unless `apply`.
 */
export const setHost = internalMutation({
  args: { userId: v.id("users"), device: v.union(v.string(), v.null()), apply: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", args.userId)).collect();
    const device_id = args.device === null ? null : resolveDeviceSelector(devices as any[], args.device);
    if (args.apply) await ctx.db.patch(args.userId, { priority_session_device_id: device_id ?? undefined });
    return { device_id, dry_run: !args.apply };
  },
});

export type TellOut ={ note_id: Id<"priority_notes">; short_id: string; session: EnsuredSession; delivered: boolean };

const SOURCE_NAME = { session: undefined, listener: "call listener", settle: "critical path" } as const;

/**
 * Append a note to a priority of an owner in the rollout, its source stamped
 * from `source` (insertPriorityNote), after making sure it has a session
 * (ensurePrioritySession). With `wake`, the note is delivered into a session
 * that was already running, the way `cast send` delivers (enqueuePendingMessage:
 * a session parked or whose host is offline gets it queued); a session started
 * just now reads it in `show` on its first turn. Without `wake` nothing is
 * delivered, and the server's own notes (listener, settle) never wake the
 * session of a priority that is asleep, set aside or done: the note waits for
 * its next look. Refused, changing nothing, for an owner outside the rollout.
 */
export async function tellPriority(
  ctx: any,
  p: Priority,
  args: { text: string; wake: boolean; source: PriorityNoteSource; now?: number; origin?: Origin; from_name?: string },
): Promise<TellOut | { error: string }> {
  if (!(await prioritySessionsOn(ctx, p))) return { error: `priority sessions are not on for ${p.short_id}'s owner` };
  const text = args.text.trim();
  if (!text) return { error: "a note needs words" };
  const session = await ensurePrioritySession(ctx, p._id, { now: args.now, origin: args.origin });
  const noteId = await insertPriorityNote(ctx, { priority_id: p._id, text, wake: args.wake, source: args.source, now: args.now });
  if (!noteId) return { error: `no priority ${p.short_id}` };
  let delivered = false;
  const wakes = args.wake && (args.source.kind === "session" || prioritySpawnable(p, args.now ?? Date.now()));
  if (wakes && session.state === "running") {
    const target: Conv = await ctx.db.get(session.conversation_id);
    const from: Conv | null = args.source.kind === "session" ? await ctx.db.get(args.source.conversation_id) : null;
    const note: Doc<"priority_notes"> = await ctx.db.get(noteId);
    const said = note.source_line ? `\nThe line it came from: "${note.source_line}"` : "";
    const body = `A note on ${p.short_id}: ${text}${said}\n\nIt is with the others in \`cast priorities show ${p.short_id}\`.`;
    await enqueuePendingMessage(ctx, target, p.user_id, {
      content: formatSessionMessage(from?.short_id ?? "unknown", body, { name: args.from_name ?? SOURCE_NAME[args.source.kind], intent: "inform" }),
      ...(from ? { from_conversation_id: from._id } : {}),
    });
    delivered = true;
  }
  return { note_id: noteId, short_id: p.short_id, session, delivered };
}

/** The server's own tell (the call listener, settleStatus): a note with its source kind, never a person's session. */
export const tellFromServer = internalMutation({
  args: {
    priority_id: v.id("priorities"),
    text: v.string(),
    wake: v.boolean(),
    source_kind: v.union(v.literal("listener"), v.literal("settle")),
    call_line: v.optional(v.string()),
    transcript_id: v.optional(v.id("transcripts")),
  },
  handler: async (ctx, args) => {
    const p: Priority | null = await ctx.db.get(args.priority_id);
    if (!p) return { error: "no such priority" };
    const source: PriorityNoteSource = args.source_kind === "listener" ? { kind: "listener", call_line: args.call_line, transcript_id: args.transcript_id } : { kind: "settle" };
    return tellPriority(ctx, p, { text: args.text, wake: args.wake, source });
  },
});

/** The most notes `show` lists since the session last looked, and the most past them it counts. */
const NOTES_SHOWN = 50;
const NOTES_MORE_COUNTED = 1000;

/**
 * What `show` adds for the owner of a priority in the rollout: its session
 * (its pinned status, and whether its host is offline), its done condition,
 * and the notes its session has not read: those after the newest one it read
 * in `show` (notes_seen_at, markNotesSeen). Before its first look, every note
 * is new, oldest first, at most NOTES_SHOWN, with how many more wait
 * (notes_more) when there are. And its spend line (lib/prioritySpend).
 */
export async function sessionFieldsFor(ctx: Ctx, p: Priority, now: number): Promise<{ priority_session: PrioritySessionInfo | null; done_when?: string; goal_brief?: string; notes_since: PriorityNoteOut[]; notes_more?: number; spend: PrioritySpend }> {
  const conv: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  let priority_session: PrioritySessionInfo | null = null;
  if (conv && !sessionDead(conv)) {
    const host: Doc<"devices"> | null = conv.owner_device_id
      ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", conv.owner_device_id)).first()
      : null;
    priority_session = {
      short_id: conv.short_id ?? String(conv._id).slice(0, 7),
      state: conv.thread_state_status ?? "starting",
      host_offline: !host || now - host.last_seen >= DEVICE_ONLINE_MS,
    };
  }
  const notes = await listPriorityNotes(ctx, p._id, { since: p.notes_seen_at, limit: NOTES_SHOWN });
  // Notes told together (one listener reply) share a created_at, and the seen mark is a time: a cap falling inside such a group shows the whole group, or marking the shown ones read would skip the rest.
  const last = notes.length === NOTES_SHOWN ? notes[notes.length - 1].created_at : null;
  if (last != null) notes.push(...(await listPriorityNotes(ctx, p._id, { at: last, limit: NOTES_MORE_COUNTED })).filter((n) => !notes.some((s) => s._id === n._id)));
  const more = last != null ? (await listPriorityNotes(ctx, p._id, { since: last, limit: NOTES_MORE_COUNTED })).length : 0;
  const shortOf = new Map<string, string>();
  for (const n of notes) {
    if (!n.source_conversation_id || shortOf.has(String(n.source_conversation_id))) continue;
    const c: Conv | null = await ctx.db.get(n.source_conversation_id);
    if (c?.short_id) shortOf.set(String(n.source_conversation_id), c.short_id);
  }
  return {
    priority_session,
    ...(p.done_when ? { done_when: p.done_when } : {}),
    ...(p.goal_brief ? { goal_brief: p.goal_brief } : {}),
    ...(more ? { notes_more: more } : {}),
    spend: await prioritySpendFor(ctx, p, now),
    notes_since: notes.map((n) => ({
      source_kind: n.source_kind,
      ...(n.source_conversation_id && shortOf.has(String(n.source_conversation_id)) ? { source_session: shortOf.get(String(n.source_conversation_id)) } : {}),
      ...(n.source_line ? { source_line: n.source_line } : {}),
      text: n.text,
      wake: n.wake,
      created_at: n.created_at,
    })),
  };
}

/**
 * The priority's own session read its notes up to `seenAt` in `show`: the
 * next `show` lists only the notes after it. Never moves back, so a note told
 * mid-turn, after that `show`, is listed at the next one.
 */
export async function markNotesSeen(ctx: Ctx, p: Priority, seenAt: number): Promise<void> {
  if (seenAt > (p.notes_seen_at ?? 0)) await ctx.db.patch(p._id, { notes_seen_at: seenAt });
}

// ── The lifecycle (pl-1202 "Code-side lifecycle") ──────────────────────────

/** The sender name on the server's own lifecycle notes (restore, merge). */
const LIFECYCLE_NAME = "priorities";

/**
 * The person brought a priority back (restore, unsnooze): its session is told
 * and woken, and one is started when it has none, the way `tell --wake` does.
 * Its first session ever, on a priority with work filed, gets the migration
 * message after its brief (ensurePrioritySession). Nothing for an owner
 * outside the rollout.
 */
export async function wakeOnRestore(ctx: any, priorityId: Id<"priorities">, how: "restored" | "woke from its snooze" | "snooze ended"): Promise<void> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p || !(await prioritySessionsOn(ctx, p))) return;
  const person = await personOf(ctx, p);
  const said = (name: string) => how === "snooze ended" ? `${name}'s snooze of it ran out` : `${name} ${how === "restored" ? "restored it" : "woke it from its snooze"}`;
  await tellPriority(ctx, p, {
    text: `${said(person)}: it is active again.`,
    wake: true,
    source: { kind: "settle" },
    from_name: LIFECYCLE_NAME,
    origin: (name) => `${said(name)}.`,
  });
}

/**
 * A snooze ran out (scheduled by doSnooze): its session is told and woken, as
 * an unsnooze does. Only while the priority is still active and snoozed until
 * this same time: a re-snooze, an earlier wake or a set-aside since makes this
 * one a no-op. It clears the snooze, so a second end scheduled for the same
 * time, or a later unsnooze, wakes nothing more.
 */
export const wakeFromSnooze = internalMutation({
  args: { priority_id: v.id("priorities"), snoozed_until: v.number() },
  handler: async (ctx, args) => {
    const p: Priority | null = await ctx.db.get(args.priority_id);
    if (!p || !isOpenPriority(p) || p.snoozed_until !== args.snoozed_until) return { woke: false };
    await ctx.db.patch(p._id, { snoozed_until: undefined });
    await wakeOnRestore(ctx, p._id, "snooze ended");
    return { woke: true };
  },
});

/** What an evaluating priority's session is told when its check comes (wakeForCheck). */
export const CHECK_DUE_NOTE = "It is time to check whether its done condition is met. Met: mark it done. Not met and waiting will not get it there: file the missing critical work, which makes it active again. Otherwise set the next check with `cast priorities check`.";

/**
 * An evaluating priority's check came (scheduled by priorityWrite doCheck):
 * its session is told and woken, as a snooze's end does. Only while it is
 * still evaluating with this same check time: a new check time, a done, or a
 * return to active since makes this one a no-op.
 */
export const wakeForCheck = internalMutation({
  args: { priority_id: v.id("priorities"), check_at: v.number() },
  handler: async (ctx, args) => {
    const p: Priority | null = await ctx.db.get(args.priority_id);
    if (!p || p.status !== "evaluating" || p.check_at !== args.check_at) return { woke: false };
    await tellPriority(ctx, p, { text: CHECK_DUE_NOTE, wake: true, source: { kind: "settle" }, from_name: LIFECYCLE_NAME });
    return { woke: true };
  },
});

/**
 * The priority went to sleep (set aside, snoozed, merged away): its session's
 * armed next looks, every trigger the session originated, are cancelled, so
 * nothing wakes it until the person brings it back.
 */
export async function cancelNextLooks(ctx: any, p: Pick<Priority, "session_id">): Promise<number> {
  return p.session_id ? cancelTasksOriginatingFrom(ctx, p.session_id) : 0;
}

/**
 * A pass to a teammate (priorityHandoff doPass), before the priority changes
 * hands: its session runs as its owner, on their host and spend, so it ends
 * with its workers and its next looks, and the priority lets go of it. The
 * new owner's starts from passedSession.
 */
export async function endSessionForPass(ctx: any, p: Priority): Promise<void> {
  const conv: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  await cancelNextLooks(ctx, p);
  if (conv && !sessionDead(conv)) await killConversation(ctx, conv.user_id, { conversation_id: conv._id, mark_completed: true }, { cause: "priority-passed" });
  if (conv) await cancelQueuedMessagesOnKill(ctx, conv._id);
}

/**
 * After a pass: the new owner's session starts (a new owner outside the
 * rollout gets none), told who passed it. Its spine plan stays linked, so
 * the session reads its predecessor's memory there.
 */
export async function passedSession(ctx: any, priorityId: Id<"priorities">, from: string): Promise<void> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p || !(await prioritySessionsOn(ctx, p))) return;
  const said = (name: string) => `${from} passed this priority to ${name}: it is theirs now, with the sessions and open tasks ${from} held on it.`;
  await tellPriority(ctx, p, { text: said(await personOf(ctx, p)), wake: true, source: { kind: "settle" }, from_name: LIFECYCLE_NAME, origin: said });
}

/**
 * A merge, after doMerge moved the links: the absorbed priority's plan body
 * goes to the survivor's session as a note (spawning it if needed), and the
 * absorbed priority's session and its subagent workers are killed, its next
 * looks cancelled first.
 */
export async function mergeSessions(ctx: any, absorbed: Priority, survivor: Priority): Promise<void> {
  if (!(await prioritySessionsOn(ctx, absorbed))) return;
  await cancelNextLooks(ctx, absorbed);
  const plan = await planBodyOf(ctx, absorbed);
  const person = await personOf(ctx, absorbed);
  const text = `${person} merged ${absorbed.short_id} "${absorbed.title}" into this priority. ` +
    (plan ? `The body of its plan ${plan.short_id}, its session's memory:\n\n${plan.body}` : "It had no plan; its tasks, plans and sessions are now linked here.");
  await tellPriority(ctx, survivor, { text, wake: true, source: { kind: "settle" }, from_name: LIFECYCLE_NAME });
  const conv: Conv | null = absorbed.session_id ? await ctx.db.get(absorbed.session_id) : null;
  // killConversation takes its nested workers (cast spawn --subagent) down with it. Its queue goes too: the merge
  // moved it under the survivor, so the kill no longer sees it as a priority's own session (killRetires).
  if (conv && !sessionDead(conv)) await killConversation(ctx, conv.user_id, { conversation_id: conv._id, mark_completed: true }, { cause: "priority-merged" });
  if (conv) await cancelQueuedMessagesOnKill(ctx, conv._id);
}

// ── Migration: one priority at a time, when the flag turns on ──────────────

/** A priority session that has not ended its first turn with a settled pin yet (dormant, blocked or done): the one migration waits on. */
function awaitingFirstPin(c: Conv): boolean {
  return !sessionDead(c) && (c.thread_state_status == null || c.thread_state_status === "working");
}

export type MigrationStep = { started: string | null; waiting_on: string | null; remaining: number; dry_run: boolean };

/**
 * The next step of the owner's migration: start the session of their
 * top-ranked active priority that has none (effectivePriorityOrder, each
 * workspace's #1 before any #2), unless one of their priority sessions is
 * still on its first turn, which the step waits on. Only active priorities
 * migrate; a set-aside or sleeping one gets its session when it is restored
 * (wakeOnRestore), and one whose session the person deleted gets one from its
 * next note. With none left, the migration is over (priority_migration_at
 * cleared). `apply: false` says what it would do and changes nothing.
 */
export async function migrateNext(ctx: any, userId: Id<"users">, opts: { apply: boolean; now?: number }): Promise<MigrationStep> {
  const now = opts.now ?? Date.now();
  const mine: Priority[] = await ctx.db.query("priorities").withIndex("by_user_workspace_active", (q: any) => q.eq("user_id", userId)).collect();
  const workspaces = [...new Set(mine.filter((p) => p.status === "active").map((p) => p.workspace))];
  const ranked: Array<{ p: Priority; at: number }> = [];
  for (const ws of workspaces) effectivePriorityOrder(await activeGroup(ctx, userId, ws)).forEach((p, i) => ranked.push({ p, at: i }));
  ranked.sort((a, b) => a.at - b.at);
  const step = (started: string | null, waiting_on: string | null, remaining: number): MigrationStep => ({ started, waiting_on, remaining, dry_run: !opts.apply });
  const open: Priority[] = [];
  let waiting: string | null = null;
  for (const { p } of ranked) {
    if (!(await prioritySessionsOn(ctx, p)) || !prioritySpawnable(p, now) || p.session_deleted_at != null) continue;
    const c: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
    if (c && awaitingFirstPin(c)) waiting ??= p.short_id;
    if (!p.session_id) open.push(p);
  }
  const next = open[0];
  if (opts.apply && !waiting && !next) await ctx.db.patch(userId, { priority_migration_at: undefined });
  if (waiting || !next) return step(null, waiting, open.length);
  if (!opts.apply) return step(next.short_id, null, open.length);
  await ensurePrioritySession(ctx, next._id, { now, origin: (person) => `priority sessions were turned on for ${person}, and this priority predates them.` });
  return step(next.short_id, null, open.length - 1);
}

/**
 * Turn priority sessions on for a person: start their migration with its
 * first step (migrateNext). Run by hand after deploy, a dry run unless
 * `apply`; a second run changes nothing while a migrated session is still on
 * its first turn. It marks the migration under way (users
 * priority_migration_at): each next step starts when the previous session
 * pins its first settled state (onPrioritySessionPin), until none is left.
 */
export const startMigration = internalMutation({
  args: { userId: v.id("users"), apply: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    if (args.apply) await ctx.db.patch(args.userId, { priority_migration_at: Date.now() });
    return migrateNext(ctx, args.userId, { apply: !!args.apply });
  },
});

/**
 * A priority's own session pinned a settled state (conversations
 * performSetThreadState): the end of a turn, so its owner's migration, while
 * one is under way, takes its next step. No polling: this is the only thing
 * that advances it.
 */
export const onPrioritySessionPin = internalMutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conv: Conv | null = await ctx.db.get(args.conversation_id);
    const p = await priorityOfOwnSession(ctx, conv);
    if (!p || !(await prioritySessionsOn(ctx, p))) return null;
    const owner: Doc<"users"> | null = await ctx.db.get(p.user_id);
    if (owner?.priority_migration_at == null) return null;
    return migrateNext(ctx, p.user_id, { apply: true });
  },
});

/** The work states a priority session may not stash or kill a session in: working, parked on a wake, or waiting on the person. */
const PRIORITY_SESSION_KEEPS: ReadonlySet<string> = new Set(["working", "dormant", "needs_input"]);

/** How far up its nest a caller is looked at for a priority's own session (a worker's worker is two). */
const MAX_NEST_DEPTH = 8;

/** The priority whose own session `conv` is, or is nested under (nestParentIdOf, up to MAX_NEST_DEPTH); null when none. */
export async function priorityOfNest(ctx: any, conv: Conv | null): Promise<Priority | null> {
  let c = conv;
  for (let depth = 0; c && depth <= MAX_NEST_DEPTH; depth++) {
    const p = await priorityOfOwnSession(ctx, c);
    if (p) return p;
    const parent = nestParentIdOf(c);
    c = parent ? await ctx.db.get(parent) : null;
  }
  return null;
}

/**
 * Why the caller, when it is a priority's own session or a worker nested
 * under one, may not stash or kill `target`; null when it may. Prompt wording
 * did not hold (the migration tried it in 2 of 4 runs), so the server refuses
 * a session that is working, dormant or waiting on the person. Its own
 * subagent workers, and a session that is done or idle, it may. Called by
 * conversations cliSetSessionVisibility.
 */
export async function prioritySessionHideRefusal(ctx: any, userId: Id<"users">, fromRef: string, target: Doc<"conversations"> | null, action: "dismiss" | "kill"): Promise<string | null> {
  if (!target) return null;
  const caller = await findConversationByAnyRefWhere(ctx, fromRef, (c) => String(c.user_id) === String(userId));
  const p = await priorityOfNest(ctx, caller);
  if (!caller || !p || String(target._id) === String(caller._id) || nestParentIdOf(target) === String(caller._id)) return null;
  const { state } = await classifyNamedWorkState(ctx, target, Date.now());
  if (!PRIORITY_SESSION_KEEPS.has(state)) return null;
  const name = target.short_id ?? String(target._id).slice(0, 7);
  const why = state === "working" ? "working" : state === "dormant" ? "dormant, waiting on a wake" : "waiting on its person";
  return `${p.short_id}'s session${String(p.session_id) === String(caller._id) ? "" : "'s worker"} cannot ${action === "kill" ? "kill" : "stash"} ${name}: it is ${why}. Send it what it needs instead (cast send), and leave it for its person to close.`;
}

/** A priority's own session ending a turn (a settled pin, conversations performSetThreadState) advances its owner's migration. */
export async function schedulePrioritySessionPin(ctx: { db: any; scheduler?: any }, conv: Conv, status: string): Promise<void> {
  if (status !== "working" && (await priorityOfOwnSession(ctx, conv))) {
    await ctx.scheduler?.runAfter(0, internal.prioritySessions.onPrioritySessionPin, { conversation_id: conv._id });
  }
}
