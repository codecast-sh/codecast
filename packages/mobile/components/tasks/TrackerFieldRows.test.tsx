// The phone's tracker fields (TrackerFieldRows), over host stand-ins for React Native. Proves: each type draws its
// own way (number, date, choice, link), a link opens the tracker's page in the outside browser, a task with no
// fields draws nothing, and a task with none of its own provider's description draws nothing.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
const opened: string[] = [];
mock.module('react-native', () => ({
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
  TouchableOpacity: host('TouchableOpacity'),
}));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), View: host('View') }));
const THEME = { cyan: '#2aa198', textMuted: '#555', textMuted0: '#777', border: '#ccc' };
mock.module('@/constants/Theme', () => ({
  Spacing: { sm: 8 },
  useTheme: () => THEME,
  themedStyles: (build: (t: typeof THEME) => unknown) => build(THEME),
}));
mock.module('@/lib/links', () => ({ openInBrowser: async (url: string) => { opened.push(url); } }));
mock.module('@codecast/web/hooks/useI18n', () => ({ useT: () => (s: string) => s, useLocale: () => 'en' }));
let held: unknown[] = [];
mock.module('@codecast/web/hooks/useTrackerFields', () => ({ useTrackerFields: () => held }));

let TestRenderer: typeof import('react-test-renderer');
let TrackerFieldRows: typeof import('./TrackerFieldRows').TrackerFieldRows;
let shown: typeof import('@codecast/shared/contracts/trackerFields').shownTrackerFields;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ TrackerFieldRows } = await import('./TrackerFieldRows'));
  ({ shownTrackerFields: shown } = await import('@codecast/shared/contracts/trackerFields'));
});

beforeEach(() => { opened.length = 0; held = []; });

const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');

function render() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<TrackerFieldRows task={{ _id: 't1', external: { provider: 'linear' } }} />); });
  return r;
}

describe('TrackerFieldRows', () => {
  test('a task with no fields draws nothing', () => {
    expect(render().toJSON()).toBeNull();
  });

  test('each type draws its own way and a link opens the outside browser', () => {
    held = shown('linear', [
      { key: 'estimate', type: 'number', number: 3 },
      { key: 'due_date', type: 'date', date: '2026-12-31' },
      { key: 'cycle', type: 'choice', text: 'Cycle 4' },
      { key: 'project', type: 'link', text: 'Mobile', url: 'https://linear.app/acme/project/mobile' },
    ]);
    const root = render().root;
    const row = (key: string) => root.findByProps({ testID: `tracker-field-${key}` });
    expect(textOf(row('estimate'))).toBe('Estimate3');
    expect(textOf(row('due_date'))).toContain('Dec 31, 2026');
    expect(textOf(row('cycle'))).toBe('CycleCycle 4');
    expect(textOf(row('project'))).toBe('ProjectMobile');
    TestRenderer.act(() => { root.findByProps({ testID: 'tracker-field-link-project' }).props.onPress(); });
    expect(opened).toEqual(['https://linear.app/acme/project/mobile']);
  });

  test('a value of a type this build does not know is skipped, not drawn', () => {
    held = shown('linear', [
      { key: 'estimate', type: 'hologram', number: 3 },
      { key: 'cycle', type: 'choice', text: 'Cycle 4' },
    ]);
    const root = render().root;
    expect(root.findAllByProps({ testID: 'tracker-field-estimate' })).toHaveLength(0);
    expect(root.findAllByProps({ testID: 'tracker-field-cycle' })).toHaveLength(1);
  });
});
