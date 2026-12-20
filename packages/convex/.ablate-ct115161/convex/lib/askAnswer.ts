import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

// A person's answer to the agent's own AskUserQuestion. It reaches the transcript
// as a tool result, which pinTurnKind never counts as a typed turn (a result of a
// Bash call is the machine's), so last_person_turn_at would miss someone who is
// plainly working with the session. Only the stamp learns of it: pinTurnKind, the
// turn opener and the pin's answer stay as they are.
//
// The question's call id says whose result it is, but not who wrote it. Machines
// close a question too, and what they write is no answer: the SDK backend denies
// an open question for any message delivered to the session (the merge's own wake
// included), and a scraped terminal dialog on an unattended agent lapses its own deadline.
// Only a result that is a real answer counts here. A person who then writes to
// the session stamps on their own, through pinTurnKind.

type Result = { tool_use_id: string; content?: string | null; is_error?: boolean | null };
type Msg = { role: string; tool_calls?: readonly { id: string; name: string }[] | null; tool_results?: readonly Result[] | null };

// What the SDK backend denies with (cli claudeSdk/backend.ts), a result that is no answer even when the transcript
// leaves its error flag off. Its one deny that carries a person's words (a pick that names nothing, with text typed
// beside it) stays theirs. A test reads the CLI's source, so these cannot drift from what it writes.
const OWN_WORDS = "The user answered in their own words instead of picking an option:";
const NO_ANSWER = ["The user replied in chat instead of answering", "The user dismissed the question", "The user doesn't want to proceed"];
// A scraped terminal dialog is synced as a synthetic question (cli daemon.ts closeSyntheticPrompt), and the daemon
// writes three resolutions for it, all there is in packages/cli: "Timed out in the terminal" (the dialog's own
// auto-deny deadline lapsed, an unattended agent's permission ask that nobody saw), "Closed in the terminal" (it left
// the pane without an answer through us: Esc or a local keypress, or a dialog superseded by the next render, so
// someone may be at the terminal; the daemon's sweep writes it later, so it can fall after an end, which only holds) and "Answered from the app" (a pick in the app).
// Only the first is a machine's, so it alone is no answer: whoever is at the terminal is the one a kill would stop,
// and a resolution nothing here names holds too (keep when in doubt).
const SYNTHETIC = "interactive-prompt-";
const TIMED_OUT = "Timed out in the terminal";

export const isPersonAnswer = (r: Result): boolean => {
  const text = (r.content ?? "").trimStart();
  if (text.startsWith(OWN_WORDS)) return true;
  if (r.is_error || NO_ANSWER.some((p) => text.startsWith(p))) return false;
  return !(r.tool_use_id.startsWith(SYNTHETIC) && text.startsWith(TIMED_OUT));
};

const askCalls = (m: Msg): string[] => (m.role === "assistant" ? (m.tool_calls ?? []).filter((c) => c.name === "AskUserQuestion").map((c) => c.id) : []);

export const askIdsOf = (msgs: readonly Msg[]): Set<string> => new Set(msgs.flatMap(askCalls));

/** How many of the newest stored messages are looked through for a question still open. */
const OPEN_ASK_ROWS = 5;

/**
 * The questions still open among the newest stored messages: asked, and with no result after. A question is not always
 * the last word (a parallel call's result can land first, a scraped card is stamped later than the real question), so a
 * few rows are read, to a bound. Read before the write.
 */
export async function openAskIds(ctx: Pick<MutationCtx, "db">, conversationId: Id<"conversations">): Promise<Set<string>> {
  const rows = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conversationId)).order("desc").take(OPEN_ASK_ROWS);
  const closed = new Set<string>();
  const open = new Set<string>();
  // Newest first: a result seen before its question closes it.
  for (const m of rows) {
    for (const id of askCalls(m)) if (!closed.has(id)) open.add(id);
    for (const r of m.tool_results ?? []) closed.add(r.tool_use_id);
  }
  return open;
}

export const answersAsk = (m: Msg, asks: ReadonlySet<string>): boolean =>
  m.role === "user" && !!m.tool_results?.some((r) => asks.has(r.tool_use_id) && isPersonAnswer(r));
