// The first message of a session started from one message of another
// ("New session from this message", web's message menu and the phone's
// long-press sheet): that message quoted whole, under a line linking back to
// it, then a blank line where the person types what they want done with it.
// Imported by the phone app too, so imports stay relative.

import { toBlockquote } from "./quoteFormat";

/** The composer seed for a new session about `text`, or null when there is
 *  nothing to quote. `title` names the source session in the link. */
export function messageSeed(text: string, link: string, title?: string | null): string | null {
  const quote = toBlockquote(text);
  if (!quote) return null;
  const name = (title || "").replace(/[[\]\s]+/g, " ").trim() || "a session";
  return `From [${name}](${link}):\n${quote}\n\n`;
}
