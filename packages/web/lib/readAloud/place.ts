// Where a read was pressed. A button outside the conversations the window
// shows (a task page's thread, a map card, a peek, a role panel) reads for the
// place it sits in: the read goes on while that place is on screen, and stops
// when it is closed or hidden. The place is the transcript the message sits
// in, not the message: a long transcript draws only the rows near the reader,
// so the message's own element goes away as it is scrolled out of range.
import { transcriptShows } from "./transcripts";

/** Whether an element is on screen: attached, and no ancestor takes it out of the layout. */
export function placeShown(el: Element): boolean {
  if (!el.isConnected) return false;
  for (let n: Element | null = el; n; n = n.parentElement) {
    if ((n as HTMLElement).hidden) return false;
    if (getComputedStyle(n).display === "none") return false;
  }
  return true;
}

/**
 * Whether the place still shows that conversation. A transcript is judged by
 * the conversation it says it draws NOW (lib/readAloud/transcripts), never by
 * being the same element: the inbox reuses one for the next session. A
 * transcript that has not said, or has taken its entry back, shows nothing:
 * a voice that stops costs less than one that reads the wrong conversation.
 * Anything else (a message outside a transcript) is judged by being on screen
 * alone.
 */
export function placeShowsConversation(place: Element, conversationId: string): boolean {
  if (!place.hasAttribute("data-cc-conversation")) return true;
  return transcriptShows(place) === conversationId;
}

/** The message's own element: a menu item is drawn in a portal, so the message is found by its id. */
function messageElement(messageId: string): Element | null {
  if (!/^[\w-]+$/.test(messageId)) return null;
  const all = document.querySelectorAll(`[data-cc-message][id="msg-${messageId}"]`);
  for (const el of all) if (placeShown(el)) return el;
  return all[0] ?? null;
}

/**
 * The place a press belongs to: the transcript holding the message (`from` is
 * the element pressed, a menu item being drawn elsewhere), or the message
 * itself where it sits in something that is no transcript.
 */
export function pressedIn(from: Element | null | undefined, messageId: string): Element | null {
  const message = from?.closest("[data-cc-message]") ?? messageElement(messageId);
  return message?.closest("[data-cc-conversation]") ?? message ?? null;
}
