// The reply an agent gives when a machine woke it (another session's message,
// a trigger, a worker's report) and it has nothing to tell the person. The
// guidance teaches it (snippets.ts MESSAGING_SNIPPET, INLINE_REPLY_NOTE, the
// worker frame); the thread folds the whole turn into one gray line
// (web lib/passRuns), and the settle classifier reads past it.
export const PASS_REPLY = "[pass]";

// A model sometimes sets the token as code or bold, or ends it with a period.
const PASS_REPLY_RE = /^[`*\s]*\[pass\][`*.\s]*$/i;

export function isPassReply(content: string | null | undefined): boolean {
  return !!content && content.length < 40 && PASS_REPLY_RE.test(content);
}

/** Text still being written that can only be the start of a pass, so a live reply does not flash it. */
export function isPassReplyStart(content: string | null | undefined): boolean {
  const text = (content ?? "").trim().replace(/^[`*]+/, "").toLowerCase();
  return !!text && (PASS_REPLY.startsWith(text) || isPassReply(content));
}
