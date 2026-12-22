// Where a read was pressed. A button outside the conversations the window
// shows (a task page's thread, a map card, a peek, a role panel) reads for the
// place it sits in: the read goes on while that place is on screen, and stops
// when it is closed or hidden.

/** Whether an element is on screen: attached, and no ancestor takes it out of the layout. */
export function placeShown(el: Element): boolean {
  if (!el.isConnected) return false;
  for (let n: Element | null = el; n; n = n.parentElement) {
    if ((n as HTMLElement).hidden) return false;
    if (getComputedStyle(n).display === "none") return false;
  }
  return true;
}

/** The message's own element: a menu item is drawn in a portal, so the message is found by its id. */
export function messageElement(messageId: string): Element | null {
  if (!/^[\w-]+$/.test(messageId)) return null;
  const all = document.querySelectorAll(`[data-cc-message][id="msg-${messageId}"]`);
  for (const el of all) if (placeShown(el)) return el;
  return all[0] ?? null;
}
