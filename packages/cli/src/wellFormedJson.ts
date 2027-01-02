// The backend parses every request's args with serde_json, which refuses a
// string escape holding half of a UTF-16 surrogate pair; the call then fails
// as "Invalid arguments provided" before any function runs, on every retry.
// Transcripts hold such halves wherever a tool or the agent cut an emoji, so
// one old message could make a whole addMessages chunk undeliverable (dropped
// after 15 retries, 2026-12-14).
//
// JSON.stringify writes a paired surrogate as the raw character and only a
// lone half as a `\udXXX` escape, so in its output every such escape preceded
// by an odd run of backslashes is a lone half. Each becomes U+FFFD, the same
// replacement the backend makes on writes (convex/lib/wellFormed.ts): a cut
// emoji costs one character, not the message.
const LONE_SURROGATE_ESCAPE = /(?<!\\)((?:\\\\)*)\\u[dD][89a-fA-F][0-9a-fA-F]{2}/g;

/** A JSON.stringify output with every lone-surrogate escape replaced by U+FFFD. */
export function wellFormedJsonBody(body: string): string {
  LONE_SURROGATE_ESCAPE.lastIndex = 0;
  if (!LONE_SURROGATE_ESCAPE.test(body)) return body;
  return body.replace(LONE_SURROGATE_ESCAPE, "$1\\ufffd");
}
