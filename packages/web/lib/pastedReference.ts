// The short reference one session uses to point at another, or at one of its
// messages (ct-112374): `jx70md3` for a session, `jx70md3#<message id>` for a
// message, the form `cast search` prints, which parseSessionMessageRef reads,
// `cast read` opens and the transcript draws as a pill that opens the message.
// Every way the app hands a reference to a composer builds it here: a message's
// "Reference in a session…" action, the @-mention narrowed to one message, and
// a pasted codecast link.
//
// A pasted link is rewritten only when the paste is exactly one such link;
// anything else (prose around a link, another site's URL, plain text) is left
// to the browser.

import { parseEntityUrl, parseSharedEntityUrl, isConvexId } from "./entityLinks";
import { parseMessageHash } from "./messageHash";
import { useInboxStore } from "../store/inboxStore";

/** A session's short id as the server names it: its own `short_id`, else the first seven characters, lowercased. */
export type ShortIdOf = (conversationId: string) => string;

export const sessionShortId: ShortIdOf = (conversationId) => {
  const s = useInboxStore.getState();
  const row = (s.conversations[conversationId] ?? s.sessions[conversationId]) as { short_id?: string } | undefined;
  return (row?.short_id || conversationId.slice(0, 7)).toLowerCase();
};

/** The reference to one message: `<session short id>#<message id>`. */
export function messageReference(conversationId: string, messageId: string, shortIdOf: ShortIdOf = sessionShortId): string {
  return `${shortIdOf(conversationId)}#${messageId}`;
}

export function pastedReference(text: string, shortIdOf: ShortIdOf = sessionShortId): string | null {
  const s = text.trim();
  if (!s || /\s/.test(s)) return null;
  const ref = parseEntityUrl(s) ?? parseSharedEntityUrl(s);
  if (!ref || ref.type !== "session" || !isConvexId(ref.id)) return null;
  const hashAt = s.indexOf("#");
  if (hashAt < 0) return shortIdOf(ref.id);
  const msg = parseMessageHash(s.slice(hashAt));
  if (!msg) return shortIdOf(ref.id);
  return isConvexId(msg.messageId) ? messageReference(ref.id, msg.messageId, shortIdOf) : null;
}
