// Leaving a deleted session's own screen, and nothing else. The stack can hold anything above it by the time the server answers a
// Delete now (Settings, a sheet, another session the person walked to), so `router.back()` would close whatever is on top. This
// removes only the routes of the deleted session from the stack that holds them, by key and by the session they show, and leaves
// every other screen where it is. Kept free of React Native and of the navigation library so a fake navigator tests it directly
// (leaveSessionScreen.test.ts).

/** The route name expo-router gives app/session/[id].tsx. The same screen embedded elsewhere (a role's standing session) has no route
 *  of its own and leaves nothing: its page is not the session's screen. */
export const SESSION_ROUTE_NAME = 'session/[id]';

export type StackRoute = { key: string; name: string; params?: { id?: unknown } | object };
export type StackState = { index: number; routes: StackRoute[] };
/** What the screen's navigation prop offers (react-navigation's own: getState, goBack and the functional dispatch). */
export type StackNavigation = {
  getState: () => StackState;
  goBack: () => void;
  dispatch: (action: (state: StackState) => unknown) => void;
};

export type LeaveResult = 'gone' | 'back' | 'removed' | 'inbox';

const idOf = (r: StackRoute) => (r.params as { id?: unknown } | undefined)?.id;

/** The stack without the deleted session's routes (this screen's own, and any other copy of the same session, opened by any of its
 *  ids: the route's and the conversation's), focus kept on the
 *  screen that was focused, or on the nearest one beneath when that one went. Null when nothing of it is there. */
export function withoutSessionRoutes(state: StackState, mine: { key: string; name: string }, ids: readonly string[]): StackState | null {
  const ours = (r: StackRoute) => r.key === mine.key || (r.name === mine.name && ids.includes(String(idOf(r) ?? '')));
  const routes = state.routes.filter((r) => !ours(r));
  if (routes.length === state.routes.length) return null;
  const focused = state.routes[state.index]?.key;
  let index = routes.findIndex((r) => r.key === focused);
  if (index < 0) index = Math.max(0, state.routes.slice(0, state.index).filter((r) => !ours(r)).length - 1);
  return { ...state, routes, index };
}

/** Leave the screen of a session that was deleted, from wherever the answer finds the app. `toInbox` is for a stack with nothing below
 *  it (a link opened it cold): the tabs go in its place. A session that is the screen on top is popped, with the animation; one with
 *  something above it is taken out of the stack under that screen, which stays. */
export function leaveSessionScreen(nav: StackNavigation, mine: { key: string; name: string }, ids: readonly string[], toInbox: () => void): LeaveResult {
  const state = nav.getState();
  const rest = withoutSessionRoutes(state, mine, ids);
  if (!rest) return 'gone';
  if (rest.routes.length === 0) { toInbox(); return 'inbox'; }
  const top = state.routes[state.routes.length - 1];
  if (top.key === mine.key && state.routes.length - rest.routes.length === 1) { nav.goBack(); return 'back'; }
  // The state is read again where the action runs: a screen that moved in between is not put back.
  nav.dispatch((live) => {
    const next = withoutSessionRoutes(live, mine, ids);
    // react-navigation's CommonActions.reset(state), spelled out so this file needs nothing of the library.
    return { type: 'RESET', payload: next ? { ...next, stale: false } : live };
  });
  return 'removed';
}
