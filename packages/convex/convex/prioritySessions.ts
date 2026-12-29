// A priority's orchestrator (design doc pl-1202): one long-running session its
// owner starts from the priority's goal line, by writing to it. Nothing else
// starts one, and a closed one stays closed until its owner writes in it.
// Here: what a start makes (orchestratorStart, makeOrchestrator, called by
// dispatch createSession), the one channel to it (tellPriority, behind `cast
// priorities tell` and the internal entry the listener and settleStatus call),
// and what `show` tells the owner of its session and notes. A note is saved
// whether or not one runs, and one started later reads it.

import { v } from "convex/values";
import { isBelowMinimum } from "@platform/flags";
import { isOpenPriority, type PriorityNoteOut, type PrioritySessionInfo, type PrioritySpend } from "@codecast/shared/contracts/priorities";
import { deviceWakesOnUse, formatSessionMessage, isReservedMachine } from "@codecast/shared/contracts";
import { internalMutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { liveOrchestrator, orchestratorLeftAsleep } from "./lib/prioritySessionGate";
import { hasFirstMessage } from "./lib/startBrief";
import { prioritiesOn } from "./lib/priorityPassSchedule";
import { canAccessDoc } from "./lib/access";
import { makePermanent } from "./lib/accessKeys";
import { insertPriorityNote, listPriorityNotes, type PriorityNoteSource } from "./lib/priorityNotes";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { priorityOfOwnSession, sessionDead, standingOrchestrator } from "./lib/prioritySessionRow";
import { prioritySessionTitle } from "./lib/prioritySessionTitle";
import { PRIORITY_SESSION_MODEL } from "@codecast/shared/contracts/prioritySessionBrief";
import { prioritySpendFor } from "./lib/prioritySpend";
import { restampParkedWake } from "./lib/parkedWake";
import { cancelTasksOriginatingFrom } from "./lib/agentTaskRows";
import { killConversation } from "./conversations";
import { sessionMover } from "./priorityPassSessions";
import { pickFailoverHost } from "./roleFailover";
import { getSystemConfig } from "./systemConfig";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { PRIVATE_LOCK } from "./privacy";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { resolveDeviceSelector } from "./lib/deviceSelector";
import { cancelQueuedMessagesOnKill, enqueuePendingMessage } from "./pendingMessages";
import { findConversationByAnyRef } from "./conversationSessionLookup";

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type Conv = Doc<"conversations">;


/** Open (active or evaluating) and not asleep: the server's own notes wake the orchestrator of no other. */
const awake = (p: Pick<Priority, "status" | "snoozed_until">, now: number): boolean => isOpenPriority(p) && !(p.snoozed_until != null && p.snoozed_until > now);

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
    .filter((d: any) => deviceWakesOnUse(d) && !isReservedMachine(d, devices) && !(d.cli_version && isBelowMinimum(d.cli_version, minCliVersion)))
    .sort((a: any, b: any) => b.last_seen - a.last_seen);
  return asleep[0]?.device_id ?? null;
}

/** The owner's name as the prompts say it. */
async function personOf(ctx: Ctx, p: Pick<Priority, "user_id">): Promise<string> {
  const owner: Doc<"users"> | null = await ctx.db.get(p.user_id);
  return owner?.name?.trim() || "the person";
}

/** The body of a priority's spine plan, or null when it has none. */
async function planBodyOf(ctx: Ctx, p: Priority): Promise<{ short_id: string; body: string } | null> {
  const plan: Doc<"plans"> | null = p.plan_id ? await ctx.db.get(p.plan_id) : null;
  const doc: Doc<"docs"> | null = plan?.doc_id ? await ctx.db.get(plan.doc_id) : null;
  const body = doc && (await canAccessDoc(ctx, p.user_id, doc)) ? doc.content?.trim() : undefined;
  return plan && body ? { short_id: plan.short_id, body } : null;
}

/**
 * The priority `ref` names, when `userId` may start its orchestrator: their own
 * open one, where priorities are on, that never had an orchestrator or whose
 * was deleted or has ended. A closed one is not replaced: writing in it brings it back.
 */
export async function orchestratorStart(ctx: Ctx, userId: Id<"users">, ref: string | undefined): Promise<Priority | null> {
  const p: Priority | null = ref ? await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.trim().toLowerCase())).first() : null;
  if (!p || String(p.user_id) !== String(userId) || !isOpenPriority(p) || !(await prioritiesOn(ctx, p.workspace))) return null;
  return (await standingOrchestrator(ctx, p)) ? null : p;
}

/**
 * createSession's options for a start from a goal line: what it runs on, where and who reads it are fixed,
 * whatever a composer sent. Where the priority takes no orchestrator (orchestratorStart: it has one, a closed one
 * included, or is not theirs to start), they make an ordinary session, still private: the person was told it would be.
 */
export async function orchestratorOpts(ctx: any, userId: Id<"users">, opts: { session_id?: string; priority?: string; first_message?: string }) {
  return {
    session_id: opts.session_id, priority: opts.priority, first_message: opts.first_message, private: true,
    agent_type: "claude_code", model: PRIORITY_SESSION_MODEL, target_device_id: (await alwaysOnHost(ctx, userId, Date.now())) ?? undefined,
  };
}

/**
 * Make `conv` the priority's orchestrator: its session_id points at it, and it
 * is persistent and filed under the priority at the person's strength, which
 * the classifier and the pass never move. `named` gives it the name an
 * orchestrator keeps: neither the titler nor the daemon replaces it.
 */
export async function makeOrchestrator(ctx: any, p: Priority, conv: Conv, opts: { named?: boolean } = {}): Promise<void> {
  const { move, recount } = sessionMover(ctx);
  await move(conv, p._id, "person", (await sessionVisibility(ctx).workspaceOf(conv)) !== p.workspace);
  await recount();
  await ctx.db.patch(conv._id, { persistent: true, ...(opts.named ? { title: prioritySessionTitle(p.title), title_is_custom: true, skip_title_generation: true } : {}) });
  await ctx.db.patch(p._id, { session_id: conv._id, session_deleted_at: undefined });
}

export type AdoptOut = { priority: string; conversation: string; adopted: boolean; already: boolean; dry_run: boolean } | { error: string };

/**
 * Make a session someone started by hand the priority's orchestrator, for a
 * priority with no live one (makeOrchestrator), private to its owner as a
 * started one is. Nothing is sent: it is already running, so it gets no brief.
 * Refuses a conversation the owner does not own, one that is dead, and one
 * that is another priority's own session. A dry run unless `apply`; adopting
 * the session it already has changes nothing. Run by hand after deploy.
 */
export const adoptPrioritySession = internalMutation({
  args: { priority: v.string(), conversation: v.string(), apply: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<AdoptOut> => {
    const p: Priority | null = await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", args.priority.trim().toLowerCase())).first();
    if (!p) return { error: `no priority ${args.priority}` };
    if (!(await prioritiesOn(ctx, p.workspace))) return { error: `priorities are off in ${p.short_id}'s workspace` };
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
    await makeOrchestrator(ctx, p, conv);
    await makePermanent(ctx, conv._id, "priority");
    await patchConversationVisibility(ctx, conv, PRIVATE_LOCK);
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

/** `session`: whether the priority's orchestrator is running ("none": never started, or closed). An older CLI prints nothing for "none". */
export type TellOut = { note_id: Id<"priority_notes">; short_id: string; session: { state: "running"; conversation_id: Id<"conversations"> } | { state: "none" }; delivered: boolean };

const SOURCE_NAME = { session: undefined, listener: "call listener", settle: "critical path" } as const;

/**
 * Append a note to a priority where priorities are on, its source stamped from
 * `source` (insertPriorityNote). With `wake`, the note is also delivered into
 * the priority's running orchestrator, the way `cast send` delivers
 * (enqueuePendingMessage: one parked or whose host is offline gets it queued).
 * It starts no orchestrator and wakes no closed one: the note is saved, and
 * whichever runs next reads it in `show`. The server's own notes (listener,
 * settle) never wake the orchestrator of a priority that is asleep, set aside
 * or done: the note waits for its next look.
 */
export async function tellPriority(
  ctx: any,
  p: Priority,
  args: { text: string; wake: boolean; source: PriorityNoteSource; now?: number; from_name?: string },
): Promise<TellOut | { error: string }> {
  if (!(await prioritiesOn(ctx, p.workspace))) return { error: `priorities are off in ${p.short_id}'s workspace` };
  const text = args.text.trim();
  if (!text) return { error: "a note needs words" };
  const noteId = await insertPriorityNote(ctx, { priority_id: p._id, text, wake: args.wake, source: args.source, now: args.now });
  if (!noteId) return { error: `no priority ${p.short_id}` };
  const live = await liveOrchestrator(ctx, p);
  // One whose owner has not sent its first message yet is not running: a note would start it, and take the brief's place.
  const target = live && (await hasFirstMessage(ctx, live, { byPerson: true })) ? live : null;
  const delivered = !!target && args.wake && (args.source.kind === "session" || awake(p, args.now ?? Date.now()));
  if (delivered) {
    const from: Conv | null = args.source.kind === "session" ? await ctx.db.get(args.source.conversation_id) : null;
    const note: Doc<"priority_notes"> = await ctx.db.get(noteId);
    const said = note.source_line ? `\nThe line it came from: "${note.source_line}"` : "";
    const body = `A note on ${p.short_id}: ${text}${said}\n\nIt is with the others in \`cast priorities show ${p.short_id}\`.`;
    await enqueuePendingMessage(ctx, target, p.user_id, {
      content: formatSessionMessage(from?.short_id ?? "unknown", body, { name: args.from_name ?? SOURCE_NAME[args.source.kind], intent: "inform" }),
      ...(from ? { from_conversation_id: from._id } : {}),
    });
  }
  return { note_id: noteId, short_id: p.short_id, session: target ? { state: "running", conversation_id: target._id } : { state: "none" }, delivered };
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
 * What `show` adds for a priority's owner: its session
 * (its pinned status, and whether its host is offline), its done condition,
 * and the notes its session has not read: those after the newest one it read
 * in `show` (notes_seen_at, markNotesSeen). Before its first look, every note
 * is new, oldest first, at most NOTES_SHOWN, with how many more wait
 * (notes_more) when there are. And its spend line (lib/prioritySpend).
 */
export async function sessionFieldsFor(ctx: Ctx, p: Priority, now: number): Promise<{ priority_session: PrioritySessionInfo | null; done_when?: string; goal_brief?: string; notes_since: PriorityNoteOut[]; notes_more?: number; spend: PrioritySpend }> {
  const conv: Conv | null = await standingOrchestrator(ctx, p);
  let priority_session: PrioritySessionInfo | null = null;
  if (conv) {
    const closed = sessionDead(conv);
    const host: Doc<"devices"> | null = conv.owner_device_id
      ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", conv.owner_device_id)).first()
      : null;
    priority_session = {
      short_id: conv.short_id ?? String(conv._id).slice(0, 7),
      state: closed ? "closed" : conv.thread_state_status ?? "starting",
      host_offline: !closed && (!host || now - host.last_seen >= DEVICE_ONLINE_MS),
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
 * The person brought a priority back (restore, unsnooze): its orchestrator is
 * told and woken, the way `tell --wake` does. With none running the note is
 * saved, and nothing starts.
 */
export async function wakeOnRestore(ctx: any, priorityId: Id<"priorities">, how: "restored" | "woke from its snooze" | "snooze ended"): Promise<void> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p) return;
  const person = await personOf(ctx, p);
  const said = how === "snooze ended" ? `${person}'s snooze of it ran out` : `${person} ${how === "restored" ? "restored it" : "woke it from its snooze"}`;
  await tellPriority(ctx, p, { text: `${said}: it is active again.`, wake: true, source: { kind: "settle" }, from_name: LIFECYCLE_NAME });
}

/**
 * A snooze ran out (scheduled by doSnooze): its orchestrator is told and
 * woken, as an unsnooze does. Only while the priority is still active and snoozed until
 * this same time: a re-snooze, an earlier wake or a set-aside since makes this
 * one a no-op. With an orchestrator running it clears the snooze, so a second end scheduled for the same
 * time, or a later unsnooze, wakes nothing more. With none, the time stays on the row: the
 * pass counts the wake as activity from it (lib/priorityPass mergePriorities).
 */
export const wakeFromSnooze = internalMutation({
  args: { priority_id: v.id("priorities"), snoozed_until: v.number() },
  handler: async (ctx, args) => {
    const p: Priority | null = await ctx.db.get(args.priority_id);
    if (!p || !isOpenPriority(p) || p.snoozed_until !== args.snoozed_until) return { woke: false };
    if (await liveOrchestrator(ctx, p)) await ctx.db.patch(p._id, { snoozed_until: undefined });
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
    // Time passed this check, which no write records: its session's "priority" stamp no longer rests on it (lib/parkedWake).
    if (p) await restampParkedWake(ctx, p.session_id);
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
 * with its workers and its next looks, and the priority lets go of it.
 */
export async function endSessionForPass(ctx: any, p: Priority): Promise<void> {
  const conv: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  await cancelNextLooks(ctx, p);
  if (conv && !sessionDead(conv)) await killConversation(ctx, conv.user_id, { conversation_id: conv._id, mark_completed: true }, { cause: "priority-passed" });
  if (conv) await cancelQueuedMessagesOnKill(ctx, conv._id);
}

/**
 * After a pass: a note says who passed it, for the orchestrator the new owner
 * may start. Its spine plan stays linked, so that one reads its predecessor's
 * memory there.
 */
export async function notePassed(ctx: any, priorityId: Id<"priorities">, from: string): Promise<void> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p) return;
  const text = `${from} passed this priority to ${await personOf(ctx, p)}: it is theirs now, with the sessions and open tasks ${from} held on it.`;
  await tellPriority(ctx, p, { text, wake: false, source: { kind: "settle" }, from_name: LIFECYCLE_NAME });
}

/**
 * A merge, after doMerge moved the links: the absorbed priority's plan body
 * goes to the survivor as a note, which wakes its orchestrator if one runs, and the
 * absorbed priority's session and its subagent workers are killed, its next
 * looks cancelled first. One left asleep is left as it is; the note is saved all the same.
 */
export async function mergeSessions(ctx: any, absorbed: Priority, survivor: Priority): Promise<void> {
  const asleep = await orchestratorLeftAsleep(ctx, absorbed);
  if (!asleep) await cancelNextLooks(ctx, absorbed);
  const plan = await planBodyOf(ctx, absorbed);
  const person = await personOf(ctx, absorbed);
  const text = `${person} merged ${absorbed.short_id} "${absorbed.title}" into this priority. ` +
    (plan ? `The body of its plan ${plan.short_id}, its session's memory:\n\n${plan.body}` : "It had no plan; its tasks, plans and sessions are now linked here.");
  await tellPriority(ctx, survivor, { text, wake: true, source: { kind: "settle" }, from_name: LIFECYCLE_NAME });
  if (asleep) return;
  const conv: Conv | null = absorbed.session_id ? await ctx.db.get(absorbed.session_id) : null;
  // killConversation takes its nested workers (cast spawn --subagent) down with it. Its queue goes too: the merge
  // moved it under the survivor, so the kill no longer sees it as a priority's own session (killRetires).
  if (conv && !sessionDead(conv)) await killConversation(ctx, conv.user_id, { conversation_id: conv._id, mark_completed: true }, { cause: "priority-merged" });
  if (conv) await cancelQueuedMessagesOnKill(ctx, conv._id);
}
