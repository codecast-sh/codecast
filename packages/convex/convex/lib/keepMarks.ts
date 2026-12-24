// A daemon sends a transcript again after a file rotation, a lost cursor or a
// reconciliation, and a text still being written again and again as it grows,
// all from a file that holds what `vault scrub` marked (storedRedaction.ts).
// Each mark keeps the length and digest of the text it replaced and where its
// markers went, so it is laid over the same words when they come back, before
// the writer reads them: neither the message nor anything derived from it
// (previews, loop state, file changes) gets them again, and words added after
// them are stored.
import { isHostedAgentType } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";
import { redactSecrets } from "../redact";
import { sha256Hex } from "./hash";
import { markSpans, textsOf, withTexts, type Span, type TextPath } from "./storedText";

/** What a mark replaced. `key` names the text within its row, `start` is how the text began (startsOf). */
export type Replaced = { key: string; start: string; digest: string; length: number; spans: Span[] };

// Keyed, like the Vault's value digests: a message can be nothing but a short value, which a bare hash would let a reader of the table guess.
const digestOf = (text: string) => sha256Hex(`codecast-stored-redaction-v1:${process.env.CONNECTION_SECRETS_KEY ?? ""}:${text}`);

const START = 64;
/** What a text that begins with a marked one is found by: its first characters, few when the marked one was short. The first is the text's own. */
const startsOf = (text: string) => Promise.all((text.length < START ? [4] : [START, 4]).map(async (n) => `${n}:${await digestOf(text.slice(0, n))}`));

/** A call or a result is the same one by its id, wherever it stands in the list by then. */
function keyOf(row: any, path: TextPath): Promise<string> {
  const [field, index, ...rest] = path;
  const part = field === "tool_calls" || field === "tool_results" ? row[field][index] : undefined;
  return digestOf(JSON.stringify([field, part?.tool_use_id ?? part?.id ?? index, ...rest]));
}

export async function replacedBy(row: any, path: TextPath, text: string, spans: Span[]): Promise<Replaced> {
  // Up to its last marker: whatever follows holds nothing taken out, so a copy cut short after it is known too.
  const head = text.slice(0, spans[spans.length - 1].end);
  return { key: await keyOf(row, path), start: (await startsOf(head))[0], digest: await digestOf(head), length: head.length, spans };
}

/** `text` with the mark laid over its beginning, or null when that is not what the mark replaced. */
async function lay(text: string, was: Replaced): Promise<string | null> {
  if (text.length < was.length) return null;
  const head = text.slice(0, was.length);
  const marked = (await digestOf(head)) === was.digest ? markSpans(head, was.spans) : null;
  return marked === null ? null : marked + text.slice(was.length);
}

export async function keepMarks<M extends { message_uuid?: string }>(ctx: any, conversation: Doc<"conversations">, messages: M[]): Promise<M[]> {
  const conversationId = conversation._id;
  // A hosted turn writes each message under one id: a new one there is new, and its calls run with the arguments it came with.
  const hosted = isHostedAgentType(conversation.agent_type);
  const inSession = (index: string, and = (q: any) => q) =>
    ctx.db.query("stored_redactions").withIndex(index, (q: any) => and(q.eq("conversation_id", conversationId)));
  if (!(await inSession("by_conversation").first())) return messages;

  return await Promise.all(messages.map(async (msg) => {
    const stored = msg.message_uuid
      ? await ctx.db.query("messages").withIndex("by_conversation_uuid", (q: any) => q.eq("conversation_id", conversationId).eq("message_uuid", msg.message_uuid)).first()
      : null;
    const marks: Replaced[] = stored
      ? (await ctx.db.query("stored_redactions").withIndex("by_row", (q: any) => q.eq("row_id", stored._id)).collect()).flatMap((m: any) => m.was ?? [])
      : [];
    if (hosted && !marks.length) return msg;
    const kept = new Map<string, string>();
    if (stored) for (const t of textsOf("messages", stored)) kept.set(await keyOf(stored, t.path), t.text);

    const changes: { path: TextPath; text: string }[] = [];
    for (const { path, text: raw } of textsOf("messages", msg)) {
      let text = path[0] === "files" ? raw : redactSecrets(raw); // as the writer stores it, so as the mark read it
      let laid = false;
      const key = await keyOf(msg, path);
      const own = marks.filter((m) => m.key === key);
      if (!own.length) {
        if (hosted) continue;
        // Words marked under another id, more after them or not, through every mark they had: each time, since a text under a new id grows too.
        for (let i = 0; i < 20; i++) {
          const marked = (await Promise.all((await startsOf(text)).map((start) => inSession("by_conversation_start", (q) => q.eq("was.start", start)).collect()))).flat();
          let next: string | null = null;
          for (const m of marked.sort((a, b) => b.was.length - a.was.length)) if ((next = await lay(text, m.was)) !== null) break;
          if (next === null) break;
          text = next;
          laid = true;
        }
      } else {
        // One edit writes a row for each item it marked, all with the same digest.
        let newest = "";
        for (const was of own) {
          const next = await lay(text, was);
          if (next === null) continue;
          text = next;
          newest = was.digest;
        }
        laid = newest !== "";
        // Short of the newest mark, only more of the marked text is taken: anything else could hold what was taken out.
        const before = kept.get(key);
        if (newest !== own[own.length - 1].digest && before !== undefined && !text.startsWith(before)) {
          text = before;
          laid = true;
        }
      }
      // A text no mark touched goes on as it came: a hosted turn keeps the words redaction hides (hostedReplay.ts).
      if (laid) changes.push({ path, text });
    }
    // A signature covers the exact thinking, so it goes when a mark changed that.
    const unsigned = changes.some((c) => c.path[0] === "thinking" && "thinking_signature" in msg) ? { thinking_signature: undefined } : {};
    return { ...msg, ...withTexts(msg, changes), ...unsigned };
  }));
}
