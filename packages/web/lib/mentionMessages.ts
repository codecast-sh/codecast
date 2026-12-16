// The @-mention narrowed from a session to one of its messages (ct-112374).
// `@jx7ej8v#` (typed, or the → key on a session row) lists that session's
// messages, newest first, and the words after the `#` filter them. Picking one
// inserts its short reference (lib/pastedReference), `jx7ej8v#<message id>`.

import type { MentionItem } from "./mentionItem";
import { isConvexId } from "./entityLinks";
import { matchScore } from "./mentionRanking";

/** `@<session short id>#<words>` at the caret: the session and the words. */
export const MESSAGE_MENTION_TRIGGER_RE = /@(jx[a-z0-9]{5,12})#([\w./\\-]*(?: [\w./\\-]+){0,4} ?)$/i;
/** The same body re-read from the text after the `@`. */
export const MESSAGE_MENTION_QUERY_RE = /^jx[a-z0-9]{5,12}#([\w./\\-]*(?: [\w./\\-]+){0,4} ?)/i;

type MessageRow = { _id: string; role?: string; content?: unknown; timestamp?: number };

const MAX_ROWS = 10;

/** The rows a narrowed mention offers: the session's messages with text, newest first, matched against the words. */
export function messageMentionItems(messages: readonly MessageRow[] | undefined, query: string): MentionItem[] {
  const q = query.trim().toLowerCase();
  const out: MentionItem[] = [];
  for (let i = (messages?.length ?? 0) - 1; i >= 0 && out.length < MAX_ROWS; i--) {
    const m = messages![i];
    if ((m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string" || !isConvexId(m._id)) continue;
    const text = m.content.replace(/\s+/g, " ").trim();
    if (!text || (q && matchScore(text, q) === Infinity)) continue;
    out.push({ id: m._id, type: "message", label: text.slice(0, 200), sublabel: m.role === "user" ? "You" : "Agent", updatedAt: m.timestamp });
  }
  return out;
}
