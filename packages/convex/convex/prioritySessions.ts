// Priority sessions (design doc pl-1202): one long-running session per
// priority, for owners on the `priority_sessions` experiment where priorities
// are on. Here: the gate, the spawn primitive (ensurePrioritySession), the
// one channel (tellPriority, behind `cast priorities tell` and the internal
// entry the listener and settleStatus call), and what `show` tells the owner
// of its session and notes.

import { v } from "convex/values";
import { isBelowMinimum } from "@platform/flags";
import { PRIORITY_SESSIONS_EXPERIMENT, type PriorityNoteOut, type PrioritySessionInfo } from "@codecast/shared/contracts/priorities";
import { deviceWakesOnUse, formatSessionMessage, isReservedDevice } from "@codecast/shared/contracts";
import { internalMutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { hasExperiment } from "./lib/experiments";
import { prioritiesOn } from "./lib/priorityPassSchedule";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { insertPriorityNote, listPriorityNotes, type PriorityNoteSource } from "./lib/priorityNotes";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { fillBrief } from "./lib/prioritySessionBrief";
import { sessionMover } from "./priorityPassSessions";
import { pickFailoverHost } from "./roleFailover";
import { getSystemConfig } from "./systemConfig";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { PRIVATE_LOCK } from "./privacy";
import { spawnSessionCore } from "./spawn";
import { enqueuePendingMessage } from "./pendingMessages";

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type Conv = Doc<"conversations">;

/** The model every priority session runs on. */
export const PRIORITY_SESSION_MODEL = "opus";

/** The owner is in the rollout: priorities on in the priority's workspace, and the experiment on for them. */
export async function prioritySessionsOn(ctx: Ctx, p: Pick<Priority, "user_id" | "workspace">): Promise<boolean> {
  return (await hasExperiment(ctx, p.user_id, PRIORITY_SESSIONS_EXPERIMENT)) && (await prioritiesOn(ctx, p.workspace));
}

/** A session that will not run again: gone, killed, ended or completed. One parked on a usage limit or an offline host is none of these. */
export function sessionDead(c: Pick<Conv, "inbox_killed_at" | "ended_at" | "status"> | null): boolean {
  return !c || c.inbox_killed_at != null || c.ended_at != null || c.status === "completed";
}

/** Only an active priority that is not asleep gets a session; a note to any other waits until it is restored. */
export function prioritySpawnable(p: Pick<Priority, "status" | "snoozed_until">, now: number): boolean {
  return p.status === "active" && !(p.snoozed_until != null && p.snoozed_until > now);
}

/**
 * The owner's always-on machine for a priority session: the healthiest
 * wake-on-use host the way a role's failover picks one (pickFailoverHost);
 * else their most recently seen wake-on-use host, offline, so the start
 * queues for it; null when they have none.
 */
export async function alwaysOnHost(ctx: Ctx, owner: Id<"users">, now: number): Promise<string | null> {
  const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", owner)).collect();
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

/** The brief (Prompt 1), filled, with the spine plan's body after it as the session's memory. */
async function briefFor(ctx: Ctx, p: Priority, origin: string | undefined, respawn: boolean): Promise<string> {
  const owner: Doc<"users"> | null = await ctx.db.get(p.user_id);
  const person = owner?.name?.trim() || "the person";
  const brief = fillBrief({ person, title: p.title, id: p.short_id, origin: origin ?? originOf(p, respawn, person) });
  const plan: Doc<"plans"> | null = p.plan_id ? await ctx.db.get(p.plan_id) : null;
  const doc: Doc<"docs"> | null = plan?.doc_id ? await ctx.db.get(plan.doc_id) : null;
  const body = doc?.content?.trim();
  return plan && body ? `${brief}\n\n---\n\n# Your memory: the body of its plan ${plan.short_id}\n\n${body}` : brief;
}

export type EnsuredSession =
  | { state: "off" }
  | { state: "waits" }
  | { state: "running"; conversation_id: Id<"conversations"> }
  | { state: "spawned"; conversation_id: Id<"conversations">; short_id: string };

/**
 * Make sure a priority whose owner is in the rollout has a live session. One
 * that runs (parked or offline included) stays; one that is unset, gone,
 * killed or ended is replaced by a new one for an active priority that is not
 * asleep: persistent, private to its owner, Claude on Opus on their
 * always-on host, filed under the priority at the person's strength, its
 * brief its first message. A set-aside, sleeping, done or merged priority
 * gets none ("waits").
 */
export async function ensurePrioritySession(ctx: any, priorityId: Id<"priorities">, opts: { origin?: string; now?: number } = {}): Promise<EnsuredSession> {
  const now = opts.now ?? Date.now();
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p || !(await prioritySessionsOn(ctx, p))) return { state: "off" };
  const prior: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  if (prior && !sessionDead(prior)) return { state: "running", conversation_id: prior._id };
  if (!prioritySpawnable(p, now)) return { state: "waits" };

  const ws = parseWorkspaceKey(p.workspace);
  const device = await alwaysOnHost(ctx, p.user_id, now);
  const { conversationId, shortId } = await spawnSessionCore(ctx, p.user_id, {
    agentType: "claude_code",
    model: PRIORITY_SESSION_MODEL,
    title: `${p.short_id} ${p.title}`.slice(0, 80),
    prompt: await briefFor(ctx, p, opts.origin, !!p.session_id),
    targetDeviceId: device,
    queueable: true,
    privacy: { team_id: ws?.type === "team" ? ws.teamId : undefined, ...PRIVATE_LOCK },
  });
  await ctx.db.patch(conversationId, { persistent: true });
  const conv: Conv = await ctx.db.get(conversationId);
  // The person's strength: the classifier and the pass never move it.
  const { move, recount } = sessionMover(ctx);
  await move(conv, p._id, "person", (await sessionVisibility(ctx).workspaceOf(conv)) !== p.workspace);
  await recount();
  await ctx.db.patch(p._id, { session_id: conversationId });
  return { state: "spawned", conversation_id: conversationId, short_id: shortId };
}

export type TellOut = { note_id: Id<"priority_notes">; short_id: string; session: EnsuredSession; delivered: boolean };

const SOURCE_NAME = { session: undefined, listener: "call listener", settle: "critical path" } as const;

/**
 * Append a note to a priority of an owner in the rollout, its source stamped
 * from `source` (insertPriorityNote), after making sure it has a session
 * (ensurePrioritySession). With `wake`, the note is delivered into a session
 * that was already running, the way `cast send` delivers (enqueuePendingMessage:
 * a session parked or whose host is offline gets it queued); a session started
 * just now reads it in `show` on its first turn. Without `wake` nothing is
 * delivered. Refused, changing nothing, for an owner outside the rollout.
 */
export async function tellPriority(
  ctx: any,
  p: Priority,
  args: { text: string; wake: boolean; source: PriorityNoteSource; now?: number },
): Promise<TellOut | { error: string }> {
  if (!(await prioritySessionsOn(ctx, p))) return { error: `priority sessions are not on for ${p.short_id}'s owner` };
  const text = args.text.trim();
  if (!text) return { error: "a note needs words" };
  const session = await ensurePrioritySession(ctx, p._id, { now: args.now });
  const noteId = await insertPriorityNote(ctx, { priority_id: p._id, text, wake: args.wake, source: args.source, now: args.now });
  if (!noteId) return { error: `no priority ${p.short_id}` };
  let delivered = false;
  if (args.wake && session.state === "running") {
    const target: Conv = await ctx.db.get(session.conversation_id);
    const from: Conv | null = args.source.kind === "session" ? await ctx.db.get(args.source.conversation_id) : null;
    const note: Doc<"priority_notes"> = await ctx.db.get(noteId);
    const said = note.source_line ? `\nThe line it came from: "${note.source_line}"` : "";
    const body = `A note on ${p.short_id}: ${text}${said}\n\nIt is with the others in \`cast priorities show ${p.short_id}\`.`;
    await enqueuePendingMessage(ctx, target, p.user_id, {
      content: formatSessionMessage(from?.short_id ?? "unknown", body, { name: SOURCE_NAME[args.source.kind], intent: "inform" }),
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
  },
  handler: async (ctx, args) => {
    const p: Priority | null = await ctx.db.get(args.priority_id);
    if (!p) return { error: "no such priority" };
    const source: PriorityNoteSource = args.source_kind === "listener" ? { kind: "listener", call_line: args.call_line } : { kind: "settle" };
    return tellPriority(ctx, p, { text: args.text, wake: args.wake, source });
  },
});

/** The most notes `show` lists since the session last looked. */
const NOTES_SHOWN = 50;

/**
 * What `show` adds for the owner of a priority in the rollout: its session
 * (its pinned status, and whether its host is offline), its done condition,
 * and the notes its session has not read: those after the newest one it read
 * in `show` (notes_seen_at, markNotesSeen). Before its first look, every note
 * is new.
 */
export async function sessionFieldsFor(ctx: Ctx, p: Priority, now: number): Promise<{ priority_session: PrioritySessionInfo | null; done_when?: string; notes_since: PriorityNoteOut[] }> {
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
  const shortOf = new Map<string, string>();
  for (const n of notes) {
    if (!n.source_conversation_id || shortOf.has(String(n.source_conversation_id))) continue;
    const c: Conv | null = await ctx.db.get(n.source_conversation_id);
    if (c?.short_id) shortOf.set(String(n.source_conversation_id), c.short_id);
  }
  return {
    priority_session,
    ...(p.done_when ? { done_when: p.done_when } : {}),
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
