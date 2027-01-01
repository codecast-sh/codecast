// The reply an agent gives when a machine woke it (another session's message,
// a trigger, a worker's report) and it has nothing to tell the person. The
// guidance teaches it (snippets.ts MESSAGING_SNIPPET); the thread folds the
// whole turn into one gray line (web lib/passRuns), and the settle classifier
// reads past it. Both take the turn's bounds from passTurns.ts.

export const PASS_REPLY = "[pass]";

// A model sometimes sets the token as code or bold, or ends it with a period.
const PASS_REPLY_RE = /^[`*\s]*\[pass\][`*.\s]*$/i;

export function isPassReply(content: string | null | undefined): boolean {
  return !!content && content.length < 40 && PASS_REPLY_RE.test(content);
}

/** An assistant row that is a pass and nothing else. Beside a tool call or a picture the token is not the agent's last word: the row stays, without it. */
export function isPassRow(text: string | null | undefined, row: { tool_calls?: readonly unknown[] | null; images?: readonly unknown[] | null }): boolean {
  return isPassReply(text) && !row.tool_calls?.length && !row.images?.length;
}

/** A message that is the agent's own working note and nothing else: `[internal]` around the whole of it. Tags inside other words leave it a message to the person. */
export function isInternalNote(content: string | null | undefined): boolean {
  const body = (content ?? "").trim();
  if (!body.startsWith("[internal]") || !body.endsWith("[/internal]")) return false;
  const note = body.slice("[internal]".length, -"[/internal]".length).trim();
  return !!note && !/\[\/?internal\]/i.test(note);
}

const NOTE_THEN_PASS_RE = /^([\s\S]*\[\/internal\])[`*\s]*\[pass\][`*.\s]*$/i;

/** The working note of a message that holds one and then passes: the turn is passed on, and the note is what the folded line opens to. */
export function noteBeforePass(content: string | null | undefined): string | null {
  const note = NOTE_THEN_PASS_RE.exec(content ?? "")?.[1].trim();
  return note && isInternalNote(note) ? note : null;
}

/** A message with no words for the person: a pass, a working note, or both. */
export function saysNothingToPerson(content: string | null | undefined): boolean {
  return isPassReply(content) || isInternalNote(content) || !!noteBeforePass(content);
}

/** Text still being written that can only be the start of a pass, so a live reply does not flash it. */
export function isPassReplyStart(content: string | null | undefined): boolean {
  const text = (content ?? "").trim().replace(/^[`*]+/, "").toLowerCase();
  return !!text && (PASS_REPLY.startsWith(text) || isPassReply(content));
}
