// The new-session sheet's start-link notice (web StartLinkNotice), drawn over
// host stand-ins for React Native. Proves: a session that would stay private
// says it will not land on its priority and offers Share summary; the press
// asks for the share, and once shared the notice says so with a one-press
// Don't share; a folder of another team, or a private one, says why with no
// share; a session that lands on its priority's team says nothing.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'), TouchableOpacity: host('TouchableOpacity'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette }));

// Where the priority lives, the active team, and what the server says the session's folder gives.
let workspace = 'team:t1';
let destination: { team_id: string; team_name: string; visibility: string } | null = null;
mock.module('@codecast/web/lib/priorityStartFolder', () => ({ priorityWorkspaceIn: () => workspace }));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: (pick: (s: unknown) => unknown) => pick({ clientState: { ui: { active_team_id: 't0' } } }) }));
mock.module('@codecast/web/hooks/useQueryNoThrow', () => ({ useQueryNoThrow: () => ({ data: destination }) }));

let TestRenderer: typeof import('react-test-renderer');
let StartLinkNotice: typeof import('./StartLinkNotice').StartLinkNotice;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ StartLinkNotice } = await import('./StartLinkNotice'));
});

beforeEach(() => { workspace = 'team:t1'; destination = { team_id: 't1', team_name: 'Union', visibility: 'private' }; });

const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
const byId = (root: import('react-test-renderer').ReactTestInstance, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
function render(shared: boolean, onShare: (on: boolean) => void = () => {}) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<StartLinkNotice priority="pri-7" path="/src/union" shared={shared} onShare={onShare} />); });
  return r;
}

describe('StartLinkNotice', () => {
  test('a session that would stay private on its priority\'s team says so, and Share summary asks for the share', () => {
    const asked: boolean[] = [];
    const r = render(false, (on) => asked.push(on));
    const [notice] = byId(r.root, 'start-link-notice-private');
    expect(textOf(notice)).toContain('Private: not on pri-7');
    const [share] = byId(r.root, 'start-link-share');
    expect(textOf(share)).toBe('Share summary with Union');
    TestRenderer.act(() => { share.props.onPress(); });
    expect(asked).toEqual([true]);
  });

  test('once shared, it says so and one press takes the share back', () => {
    const asked: boolean[] = [];
    const r = render(true, (on) => asked.push(on));
    expect(textOf(byId(r.root, 'start-link-notice-sharing')[0])).toContain('Summary shared with Union · on pri-7');
    TestRenderer.act(() => { byId(r.root, 'start-link-unshare')[0].props.onPress(); });
    expect(asked).toEqual([false]);
  });

  test("a folder of another team says whose, with no share to offer", () => {
    destination = { team_id: 't2', team_name: 'Acme', visibility: 'summary' };
    const r = render(false);
    expect(textOf(byId(r.root, 'start-link-notice-folder')[0])).toBe('This folder belongs to Acme: not on pri-7');
    expect(byId(r.root, 'start-link-share')).toHaveLength(0);
  });

  test('a folder that keeps it private outright says so', () => {
    destination = null;
    expect(textOf(byId(render(false).root, 'start-link-notice-locked')[0])).toBe('This folder is private: not on pri-7');
  });

  test("a session that lands on its priority's team (not the active one) names that team; on the active one, nothing", () => {
    destination = { team_id: 't1', team_name: 'Union', visibility: 'summary' };
    expect(textOf(byId(render(false).root, 'start-link-notice-shared')[0])).toBe('Shared with Union · on pri-7');
    destination = { team_id: 't0', team_name: 'Home', visibility: 'summary' };
    workspace = 'team:t0';
    expect(render(false).toJSON()).toBeNull();
  });
});
