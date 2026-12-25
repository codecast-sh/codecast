// Which conversation each session screen in the root stack shows, by the key of
// the route that draws it. The route alone does not say: a session link may carry
// a short id, a role's page (app/org/[id]) is a session screen under the role's
// id, and the slide-out swaps the conversation in place. Every screen in the
// stack stays mounted, so the ones here are the ones that are open.
const shown = new Map<string, string>();

/** A session screen says what it shows; the returned call takes it back. */
export function noteSessionScreen(routeKey: string, conversationId: string): () => void {
  shown.set(routeKey, conversationId);
  return () => {
    if (shown.get(routeKey) === conversationId) shown.delete(routeKey);
  };
}

type StackState = { index?: number; routes: readonly { key?: string }[] };

/** How many screens lie over the nearest one showing this conversation: 0 when
 *  it is the screen on top, null when none in this stack shows it. */
export function screensOverSession(state: StackState | undefined, conversationId: string): number | null {
  if (!state) return null;
  const top = state.index ?? state.routes.length - 1;
  for (let at = top; at >= 0; at--) {
    const key = state.routes[at]?.key;
    if (key && shown.get(key) === conversationId) return top - at;
  }
  return null;
}
