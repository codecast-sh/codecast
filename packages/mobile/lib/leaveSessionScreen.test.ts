// Leaving a deleted session's own screen, driven through a fake navigator: a stack that reduces the same two actions react-navigation's
// stack does for this (go back from the top, and a reset to a given state). Proves it removes the session's routes and nothing else,
// whatever sits above them when the server answers.
// Run: cd packages/mobile && bun test lib/leaveSessionScreen.test.ts
import { describe, expect, test } from 'bun:test';
import { leaveSessionScreen, SESSION_ROUTE_NAME, withoutSessionRoutes, type StackNavigation, type StackRoute, type StackState } from './leaveSessionScreen';

const S = SESSION_ROUTE_NAME;
const route = (key: string, name: string, id?: string): StackRoute => ({ key, name, params: id ? { id } : {} });
const TABS = route('tabs-1', '(tabs)');
const SETTINGS = route('settings-1', 'settings');
const SHEET = route('sheet-1', 'sheet');

function fake(routes: StackRoute[], index = routes.length - 1) {
  const log: string[] = [];
  const nav = { state: { index, routes, stale: false, key: 'stack' } as StackState & { key: string; stale: boolean }, log, moveBeforeDispatch: undefined as (() => void) | undefined };
  const navigation: StackNavigation = {
    getState: () => nav.state,
    goBack: () => { log.push('goBack'); nav.state = { ...nav.state, routes: nav.state.routes.slice(0, -1), index: nav.state.index - 1 }; },
    dispatch: (fn) => {
      log.push('dispatch');
      nav.moveBeforeDispatch?.();
      const action = fn(nav.state) as { type: string; payload: StackState & { key: string; stale: boolean } };
      if (action.type === 'RESET') nav.state = action.payload;
    },
  };
  return { nav, navigation, keys: () => nav.state.routes.map((r) => r.key), focused: () => nav.state.routes[nav.state.index]?.key };
}
const inbox = () => { const calls: string[] = []; return { calls, go: () => { calls.push('inbox'); } }; };
const mine = (r: StackRoute) => ({ key: r.key, name: r.name });

describe('leaving a deleted session\'s screen', () => {
  test('the screen on top is popped, with its animation', () => {
    const A = route('a', S, 'A'); const f = fake([TABS, A]); const i = inbox();
    expect(leaveSessionScreen(f.navigation, mine(A), ['A'], i.go)).toBe('back');
    expect(f.nav.log).toEqual(['goBack']);
    expect(f.keys()).toEqual(['tabs-1']);
    expect(i.calls).toEqual([]);
  });

  // The old way (router.back()) closed whatever was on top: Settings here, which the person opened after the session.
  test('Settings opened above it stays, and the session is gone from beneath it', () => {
    const A = route('a', S, 'A'); const f = fake([TABS, A, SETTINGS]);
    expect(leaveSessionScreen(f.navigation, mine(A), ['A'], inbox().go)).toBe('removed');
    expect(f.keys()).toEqual(['tabs-1', 'settings-1']);
    expect(f.focused()).toBe('settings-1');
    // Going back from Settings lands on the tabs, not on the deleted session.
    f.navigation.goBack();
    expect(f.keys()).toEqual(['tabs-1']);
  });

  test('a sheet above it stays, and so does another session the person walked to', () => {
    const A = route('a', S, 'A'); const B = route('b', S, 'B');
    for (const above of [[SHEET], [B], [B, SHEET]]) {
      const f = fake([TABS, A, ...above]);
      leaveSessionScreen(f.navigation, mine(A), ['A'], inbox().go);
      expect(f.keys()).toEqual(['tabs-1', ...above.map((r) => r.key)]);
      expect(f.focused()).toBe(above[above.length - 1].key);
    }
  });

  test('a screen under the deleted one keeps its place, and focus stays on what was focused', () => {
    const A = route('a', S, 'A'); const B = route('b', S, 'B');
    const f = fake([TABS, B, A, SETTINGS]);
    leaveSessionScreen(f.navigation, mine(A), ['A'], inbox().go);
    expect(f.keys()).toEqual(['tabs-1', 'b', 'settings-1']);
    expect(f.focused()).toBe('settings-1');
  });

  test('the same session open twice leaves neither copy, and nothing else', () => {
    const A1 = route('a1', S, 'A'); const A2 = route('a2', S, 'A'); const B = route('b', S, 'B');
    const f = fake([TABS, A1, B, A2]);
    expect(leaveSessionScreen(f.navigation, mine(A2), ['A'], inbox().go)).toBe('removed');
    expect(f.keys()).toEqual(['tabs-1', 'b']);
    expect(f.focused()).toBe('b');
    const g = fake([TABS, A1, A2, SETTINGS]);
    leaveSessionScreen(g.navigation, mine(A2), ['A'], inbox().go);
    expect(g.keys()).toEqual(['tabs-1', 'settings-1']);
  });

  test('a copy opened by the conversation id of a session the screen knows by another id is found by either', () => {
    const A = route('a', S, 'local-A'); const A2 = route('a2', S, 'convex-A'); const f = fake([TABS, A2, A, SETTINGS]);
    leaveSessionScreen(f.navigation, mine(A), ['local-A', 'convex-A'], inbox().go);
    expect(f.keys()).toEqual(['tabs-1', 'settings-1']);
  });

  // A link opened the app on the session: nothing is below it, so the tabs go in its place instead of an empty stack.
  test('a deep link with nothing below it goes to the inbox', () => {
    const A = route('a', S, 'A'); const f = fake([A]); const i = inbox();
    expect(leaveSessionScreen(f.navigation, mine(A), ['A'], i.go)).toBe('inbox');
    expect(i.calls).toEqual(['inbox']);
    expect(f.nav.log).toEqual([]);
  });

  // The answer came after the person had already left, or while the app was away: the route is looked up by key when the answer
  // arrives, so a screen that is no longer there costs nothing and one that moved is not mistaken for another.
  test('a screen already gone leaves nothing to do', () => {
    const A = route('a', S, 'A'); const f = fake([TABS, SETTINGS]); const i = inbox();
    expect(leaveSessionScreen(f.navigation, mine(A), ['A'], i.go)).toBe('gone');
    expect(f.nav.log).toEqual([]);
    expect(i.calls).toEqual([]);
  });

  test('the stack is read again where the action runs: a screen pushed in between stays', () => {
    const A = route('a', S, 'A'); const f = fake([TABS, A, SETTINGS]);
    f.nav.moveBeforeDispatch = () => { f.nav.state = { ...f.nav.state, routes: [...f.nav.state.routes, SHEET], index: 3 }; };
    leaveSessionScreen(f.navigation, mine(A), ['A'], inbox().go);
    expect(f.keys()).toEqual(['tabs-1', 'settings-1', 'sheet-1']);
    expect(f.focused()).toBe('sheet-1');
  });

  test('only routes of the session screen are taken for a copy: another screen that carries the same id param stays', () => {
    const A = route('a', S, 'A'); const OTHER = route('call-1', 'call/[id]', 'A');
    expect(withoutSessionRoutes({ index: 2, routes: [TABS, OTHER, A] }, mine(A), ['A'])!.routes.map((r) => r.key)).toEqual(['tabs-1', 'call-1']);
  });

  test('the screen only leaves through its own route, never through the router\'s back', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(import.meta.dir, '../app/session/[id].tsx'), 'utf8') as string;
    expect(src).toContain('onDeleted={() => leaveDeletedScreen(');
    expect(src).not.toMatch(/onDeleted=\{\(\) => \(router/);
    expect(src).toContain('leaveSessionScreen(');
    // A page that draws the session in place (a role's) has no screen of its own and leaves nothing.
    expect(src).toContain('if (screenRoute.name === SESSION_ROUTE_NAME)');
  });
});
