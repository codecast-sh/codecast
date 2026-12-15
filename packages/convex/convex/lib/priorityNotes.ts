// Notes to a priority's session (prioritiesSchema priority_notes): the one
// channel the person's own sessions, the call listener and settleStatus use to
// tell a priority something. A note is its owner's alone. Its source line is
// stamped here, never taken from the caller: for a session, that session's
// latest line from the owner; for the listener, the call line it routed.
import type { Doc, Id } from "../_generated/dataModel";

export type PriorityNote = Doc<"priority_notes">;

/** Where a note came from. Only a session note names a conversation, and only a listener note carries its call line (e.g. `cl-280:14`) and its call. */
export type PriorityNoteSource =
  | { kind: "session"; conversation_id: Id<"conversations"> }
  | { kind: "listener"; call_line?: string; transcript_id?: Id<"transcripts"> }
  | { kind: "settle" };

/** The longest note text and source line kept; the rest is cut. */
export const PRIORITY_NOTE_TEXT_MAX = 4000;
export const PRIORITY_NOTE_LINE_MAX = 1000;

/** The owner's latest line typed into a session (user_sends; a decision option they clicked is not typed), or undefined when they typed none there. */
export async function latestLineFrom(ctx: { db: any }, conversationId: Id<"conversations">, owner: Id<"users">): Promise<string | undefined> {
  const send: Doc<"user_sends"> | null = await ctx.db
    .query("user_sends")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conversationId))
    .order("desc")
    .filter((q: any) => q.and(q.eq(q.field("user_id"), owner), q.neq(q.field("decision.picked"), true)))
    .first();
  return send?.text.slice(0, PRIORITY_NOTE_LINE_MAX);
}

/** Append a note to a priority, owned by the priority's owner, its source line stamped from `source`. Null when the priority is gone. */
export async function insertPriorityNote(
  ctx: { db: any },
  args: { priority_id: Id<"priorities">; text: string; wake: boolean; source: PriorityNoteSource; now?: number },
): Promise<Id<"priority_notes"> | null> {
  const p: Doc<"priorities"> | null = await ctx.db.get(args.priority_id);
  if (!p) return null;
  const { source } = args;
  const source_line = source.kind === "session" ? await latestLineFrom(ctx, source.conversation_id, p.user_id)
    : source.kind === "listener" ? source.call_line?.slice(0, PRIORITY_NOTE_LINE_MAX)
      : undefined;
  return ctx.db.insert("priority_notes", {
    priority_id: p._id,
    owner: p.user_id,
    text: args.text.slice(0, PRIORITY_NOTE_TEXT_MAX),
    wake: args.wake,
    source_kind: source.kind,
    ...(source.kind === "session" ? { source_conversation_id: source.conversation_id } : {}),
    ...(source.kind === "listener" && source.transcript_id ? { source_transcript_id: source.transcript_id } : {}),
    ...(source_line ? { source_line } : {}),
    created_at: args.now ?? Date.now(),
  });
}

/** A priority's notes written after `since` (all when omitted), or at exactly `at`, oldest first, at most `limit` (the oldest of them when there are more, so a reader marking what it was shown read never skips one). */
export async function listPriorityNotes(
  ctx: { db: any },
  priorityId: Id<"priorities">,
  opts: { since?: number; at?: number; limit?: number } = {},
): Promise<PriorityNote[]> {
  const rows: PriorityNote[] = await ctx.db
    .query("priority_notes")
    .withIndex("by_priority_created", (q: any) => {
      const mine = q.eq("priority_id", priorityId);
      return opts.at != null ? mine.eq("created_at", opts.at) : opts.since != null ? mine.gt("created_at", opts.since) : mine;
    })
    .take(opts.limit ?? 100);
  return rows;
}
