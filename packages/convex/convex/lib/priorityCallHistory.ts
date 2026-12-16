// A priority's calls, for its page's History (priorities.show, its owner
// only). Each listener note on it (lib/priorityNotes, source listener) is one
// entry: the call's lines it quoted (quotesOf), whether the priority's session
// has read the note, and what that session sent other sessions afterwards:
// its messages (pending_messages it sent) and the sessions it started
// (spawned_by), from the note until the next note reached the priority, at
// most THEN_WINDOW_MS, and only once it read the note. A priority started from
// a call (from_call) with no listener note of that call (a create typed from
// a call, or one the listener started before it wrote the call's note) gets an
// entry without quotes. No Convex functions here.

import type { Doc } from "../_generated/dataModel";
import type { PriorityCallEntry, PriorityCallSend } from "@codecast/shared/contracts/priorities";
import { SESSION_MESSAGE_RE, stripInjectionNoise } from "@codecast/shared/contracts";
import { callPathRef } from "@codecast/shared/contracts/callLinks";
import { quotesOf } from "./priorityListener";

/** The most calls one page shows, newest first. */
const CALLS_SHOWN = 20;
/** The most of a priority's notes read to find its calls and when each one's window ends. */
const NOTES_READ = 200;
/** How long after a note what the session sent still counts as following it. */
export const THEN_WINDOW_MS = 6 * 3600_000;
/** The most messages from the priority's session read, and the most an entry shows. */
const SENDS_READ = 300;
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

  const sent = session ? await sendsFrom(ctx, p, session, drafts) : [];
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

/** What the priority's session sent its owner's other sessions inside any read entry's window, oldest first. */
async function sendsFrom(ctx: Ctx, p: Priority, session: Conv, drafts: ReadonlyArray<{ at: number; until: number; read: boolean }>): Promise<PriorityCallSend[]> {
  const windows = drafts.filter((d) => d.read && d.until > d.at);
  if (!windows.length) return [];
  const inside = (at: number) => windows.some((w) => at >= w.at && at < w.until);
  const out: Array<PriorityCallSend & { target: Conv["_id"] }> = [];
  const messages: Doc<"pending_messages">[] = await ctx.db
    .query("pending_messages")
    .withIndex("by_from_conversation", (q: any) => q.eq("from_conversation_id", session._id))
    .take(SENDS_READ);
  for (const m of messages) {
    if (!inside(m.created_at) || String(m.conversation_id) === String(session._id) || m.status === "cancelled") continue;
    out.push({ kind: "send", session: "", title: "", text: plain(m.content), at: m.created_at, target: m.conversation_id });
  }
  for (const w of windows) {
    const spawned: Conv[] = await ctx.db
      .query("conversations")
      .withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", session._id).gte("_creationTime", w.at).lt("_creationTime", w.until))
      .take(THEN_SHOWN);
    for (const c of spawned) out.push({ kind: "spawn", session: "", title: "", text: "", at: c._creationTime, target: c._id });
  }
  const kept: PriorityCallSend[] = [];
  const targets = new Map<string, Promise<Conv | null>>();
  // Each window shows at most THEN_SHOWN, so no more targets than that are read for it.
  for (const s of out.sort((a, b) => a.at - b.at).slice(0, windows.length * THEN_SHOWN * 2)) {
    if (!targets.has(String(s.target))) targets.set(String(s.target), ctx.db.get(s.target));
    const target = await targets.get(String(s.target))!;
    // Only the owner's own sessions: the page is theirs, and a teammate's session is not theirs to list here.
    if (!target || String(target.user_id) !== String(p.user_id)) continue;
    const { target: _t, ...rest } = s;
    kept.push({ ...rest, session: target.short_id ?? String(target._id).slice(0, 7), title: target.title?.trim() || "Untitled session" });
  }
  return kept;
}
