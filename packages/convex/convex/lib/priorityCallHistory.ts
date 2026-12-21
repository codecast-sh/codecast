// A priority's calls, for its page's History (priorities.show, its owner
// only). Each listener note on it (lib/priorityNotes, source listener) is one
// entry: the call's lines it quoted (quotesOf), whether the priority's session
// has read the note, and what that session sent other sessions afterwards
// (sendsFrom): the sessions it started, and its messages to those and to the
// sessions on the priority, from the note until the next note reached the
// priority, at most THEN_WINDOW_MS, and only once it read the note. Every read
// is a range by sender, target and time, and only the newest THEN_CALLS calls
// look, since `show` backs every pri-N pill and must stay cheap. A priority
// started from a call (from_call) with no listener note of that call (a create
// typed from a call, or one the listener started before it wrote the call's
// note) gets an entry without quotes. No Convex functions here.

import type { Doc } from "../_generated/dataModel";
import type { PriorityCallEntry, PriorityCallSend } from "@codecast/shared/contracts/priorities";
import { SESSION_MESSAGE_RE, callPathRef, stripInjectionNoise } from "@codecast/shared/contracts";
import { quotesOf } from "./priorityListener";

/** The most calls one page shows, newest first. */
const CALLS_SHOWN = 20;
/** The most of a priority's notes read to find its calls and when each one's window ends. */
const NOTES_READ = 200;
/** How long after a note what the session sent still counts as following it. */
export const THEN_WINDOW_MS = 6 * 3600_000;
/** The newest calls whose follow-up sends are looked for. */
const THEN_CALLS = 5;
/** The most of the sessions on a priority its messages are looked for in, newest first, and the most an entry shows. */
const TARGETS_READ = 30;
const THEN_SHOWN = 6;
const TEXT_MAX = 280;
/** A started priority's note is written in the mutation that creates it. */
const STARTED_WITHIN_MS = 60_000;

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type Conv = Doc<"conversations">;

/** A message's words without the session-message envelope, on one line, cut. */
function plain(content: string): string {
  const body = SESSION_MESSAGE_RE.exec(stripInjectionNoise(content))?.[2] ?? content;
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > TEXT_MAX ? `${flat.slice(0, TEXT_MAX - 1)}…` : flat;
}

export async function callsFor(ctx: Ctx, p: Priority): Promise<PriorityCallEntry[]> {
  // Newest first: a note's window ends at the one before it in this list.
  const notes: Doc<"priority_notes">[] = await ctx.db
    .query("priority_notes")
    .withIndex("by_priority_created", (q: any) => q.eq("priority_id", p._id))
    .order("desc")
    .take(NOTES_READ);
  const session: Conv | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  const readUpTo = p.notes_seen_at ?? -1;

  type Draft = { transcript: Doc<"transcripts">["_id"]; at: number; until: number; read: boolean; started: boolean; text: string };
  const drafts: Draft[] = [];
  notes.forEach((n, i) => {
    if (n.source_kind !== "listener" || !n.source_transcript_id || drafts.length >= CALLS_SHOWN) return;
    const started = !!p.from_call && String(p.from_call) === String(n.source_transcript_id) && n.created_at - p.first_seen_at < STARTED_WITHIN_MS;
    const next = i > 0 ? notes[i - 1].created_at : Infinity;
    drafts.push({ transcript: n.source_transcript_id, at: n.created_at, until: Math.min(next, n.created_at + THEN_WINDOW_MS), read: n.created_at <= readUpTo, started, text: n.text });
  });
  if (p.from_call && !drafts.some((d) => String(d.transcript) === String(p.from_call))) {
    const at = p.first_seen_at;
    const newer = notes.filter((n) => n.created_at > at).map((n) => n.created_at);
    drafts.push({ transcript: p.from_call, at, until: Math.min(at + THEN_WINDOW_MS, ...newer), read: true, started: true, text: "" });
  }
  if (!drafts.length) return [];

  const sent = session ? await sendsFrom(ctx, p, session, [...drafts].sort((a, b) => b.at - a.at).filter((d) => d.read).slice(0, THEN_CALLS)) : [];
  const out: PriorityCallEntry[] = [];
  for (const d of drafts) {
    const t: Doc<"transcripts"> | null = await ctx.db.get(d.transcript);
    if (!t) continue;
    out.push({
      call: callPathRef({ _id: String(t._id), short_id: t.short_id }),
      title: t.title?.trim() || "Call",
      at: d.at,
      started: d.started,
      quotes: d.text ? quotesOf(d.text) : [],
      told: session?.short_id ? { session: session.short_id, read: d.read } : null,
      then: d.read ? sent.filter((s) => s.at >= d.at && s.at < d.until).slice(0, THEN_SHOWN) : [],
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/**
 * What the priority's session sent inside the given windows, oldest first:
 * the sessions it started (spawned_by), and its messages to those and to the
 * sessions on this priority (conversations.priority_id), each read by sender,
 * target and time. Only the owner's own sessions are listed.
 */
async function sendsFrom(ctx: Ctx, p: Priority, session: Conv, windows: ReadonlyArray<{ at: number; until: number }>): Promise<PriorityCallSend[]> {
  const open = windows.filter((w) => w.until > w.at);
  if (!open.length) return [];
  const out: PriorityCallSend[] = [];
  const targets = new Map<string, Conv>();
  const named = (c: Conv) => ({ session: c.short_id ?? String(c._id).slice(0, 7), title: c.title?.trim() || "Untitled session" });
  const mine = (c: Conv) => String(c.user_id) === String(p.user_id) && String(c._id) !== String(session._id);
  for (const w of open) {
    const spawned: Conv[] = await ctx.db
      .query("conversations")
      .withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", session._id).gte("_creationTime", w.at).lt("_creationTime", w.until))
      .take(THEN_SHOWN);
    for (const c of spawned.filter(mine)) {
      targets.set(String(c._id), c);
      out.push({ kind: "spawn", ...named(c), text: "", at: c._creationTime });
    }
  }
  const linked: Conv[] = await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", p._id)).order("desc").take(TARGETS_READ);
  for (const c of linked.filter(mine)) targets.set(String(c._id), c);
  for (const target of targets.values()) {
    for (const w of open) {
      const sent: Doc<"pending_messages">[] = await ctx.db
        .query("pending_messages")
        .withIndex("by_from_conversation", (q: any) => q.eq("from_conversation_id", session._id).eq("conversation_id", target._id).gte("_creationTime", w.at).lt("_creationTime", w.until))
        .take(THEN_SHOWN);
      for (const m of sent) if (m.status !== "cancelled") out.push({ kind: "send", ...named(target), text: plain(m.content), at: m.created_at });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
