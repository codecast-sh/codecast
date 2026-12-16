// A codecast link pasted into a composer becomes the short reference an agent
// and `cast read` understand (ct-112374). "Copy link to this message" and a
// session's Copy link put a long URL on the clipboard; pasted into another
// session's composer it reaches the agent as a URL it cannot read, and the
// transcript draws it as a bare link. The app knows what the link names, so
// the composer holds `jx70md3` for a session or `jx70md3#<message id>` for one
// message (the form `cast search` prints, which parseSessionMessageRef reads
// and the transcript draws as a pill that opens that message).
//
// Only a paste that is exactly one such link is rewritten; anything else
// (prose around a link, another site's URL, plain text) is left to the browser.

import { parseEntityUrl, parseSharedEntityUrl, isConvexId } from "./entityLinks";
import { parseMessageHash } from "./messageHash";

/** The session's short id: its own `short_id`, else the first seven characters, as the server names it. */
export type ShortIdOf = (conversationId: string) => string | undefined;

export function pastedReference(text: string, shortIdOf?: ShortIdOf): string | null {
  const s = text.trim();
  if (!s || /\s/.test(s)) return null;
  const ref = parseEntityUrl(s) ?? parseSharedEntityUrl(s);
  if (!ref || ref.type !== "session" || !isConvexId(ref.id)) return null;
  const short = shortIdOf?.(ref.id) || ref.id.slice(0, 7);
  const hashAt = s.indexOf("#");
  if (hashAt < 0) return short;
  const msg = parseMessageHash(s.slice(hashAt));
  if (!msg) return short;
  return isConvexId(msg.messageId) ? `${short}#${msg.messageId}` : null;
}
