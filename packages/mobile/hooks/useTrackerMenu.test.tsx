// The Tracker rows of the Tasks sheet, driven the way a person drives them:
// the sheets are read from the popup queue, a tap runs the row's onPress as
// PopupHost does after the sheet leaves. The sources the workspace holds are
// stood in for; everything else is the real hook and the real popups.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

let sources: unknown[] = [];
mock.module('@codecast/web/hooks/useSyncIssueSyncSources', () => ({ useIssueSyncSources: () => sources }));

let TestRenderer: typeof import('react-test-renderer');
let useTrackerMenu: typeof import('./useTrackerMenu').useTrackerMenu;
let popups: typeof import('@/lib/popups');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  popups = await import('@/lib/popups');
  ({ useTrackerMenu } = await import('./useTrackerMenu'));
});

const own = { id: 'own' };
const gh = (repo: string) => ({ id: `gh-${repo}`, external: { provider: 'github', repo } });
const lin = { id: 'lin', external: { provider: 'linear', team_key: 'ENG', team_id: 't-ENG' } };
const ALL = [own, gh('acme/api'), gh('acme/web'), lin];
let rows: typeof ALL = ALL;
const ghSources = [{ external_id: 'acme/api', provider: 'github', kind: 'github_repo', name: 'acme/api' }];

type Menu = ReturnType<typeof useTrackerMenu>;
function mount(initial = { filter: '', scope: '' }, grouped = false) {
  const state = { pick: initial, menu: null as unknown as Menu, redraw: () => {} };
  function Probe() {
    const [pick, setPick] = React.useState(initial);
    const [, bump] = React.useState(0);
    state.pick = pick;
    state.redraw = () => TestRenderer.act(() => bump((n) => n + 1));
    state.menu = useTrackerMenu({ rows, counted: rows, shown: rows, pick, setPick, grouped });
    return null;
  }
  TestRenderer.act(() => { TestRenderer.create(<Probe />); });
  return state;
}
const top = () => popups.shownPopup(popups.usePopups.getState()) as Extract<import('@/lib/popups').Popup, { kind: 'sheet' }> | undefined;
/** Takes the sheet down and runs the tapped row, as PopupHost does. */
function tap(label: RegExp | string) {
  const sheet = top()!;
  const item = sheet.items.find((i) => (typeof label === 'string' ? i.label === label : label.test(i.label)))!;
  TestRenderer.act(() => { popups.closePopup((sheet as unknown as { id: number }).id, item.onPress); });
}

beforeEach(() => { sources = []; rows = ALL; popups.usePopups.setState({ queue: [], held: false }); });

describe('the Tracker row of the sheet', () => {
  test('shows once the workspace uses a tracker, and not before', () => {
    expect(mount().menu.offered).toBe(true); // the rows carry github and linear
    rows = [own];
    expect(mount().menu.offered).toBe(false);
    sources = ghSources;
    expect(mount().menu.offered).toBe(true); // a connected source with no task yet
  });

  test('a tap picks a tracker, the sheet comes back with it checked, a second tap picks another', () => {
    const s = mount();
    TestRenderer.act(() => s.menu.openTrackers());
    expect(top()!.title).toBe('Tracker');
    expect(top()!.items.map((i) => [i.label, !!i.selected])).toEqual([
      ['Any', true], ['codecast (1)', false], ['GitHub (2)', false], ['Linear (1)', false],
    ]);
    tap('GitHub (2)');
    expect(s.pick.filter).toBe('github');
    expect(top()!.items.map((i) => !!i.selected)).toEqual([false, false, true, false]);
    tap('Linear (1)');
    expect(s.pick.filter).toBe('github,linear');
    expect(s.menu.chip).toBe('GitHub, Linear');
    tap('GitHub (2)');
    expect(s.pick.filter).toBe('linear');
  });

  test('the sheet that comes back shows what synced while it was open', () => {
    rows = [own, gh('acme/api')];
    const s = mount();
    TestRenderer.act(() => s.menu.openTrackers());
    rows = ALL;
    s.redraw();
    tap('GitHub (1)');
    expect(top()!.items.map((i) => i.label)).toEqual(['Any', 'codecast (1)', 'GitHub (2)', 'Linear (1)']);
  });

  test('Any clears the pick and its place', () => {
    const s = mount({ filter: 'github', scope: 'acme/api' });
    TestRenderer.act(() => s.menu.openTrackers());
    tap('Any');
    expect(s.pick).toEqual({ filter: '', scope: '' });
    expect(top()).toBeUndefined();
  });

  test('widening the pick drops the place; the place sheet narrows one tracker', () => {
    sources = ghSources;
    const s = mount({ filter: 'github', scope: '' });
    expect(s.menu.scopeNoun).toBe('Repository');
    TestRenderer.act(() => s.menu.openScope());
    expect(top()!.title).toBe('Repository');
    tap('acme/api (1)');
    expect(s.pick).toEqual({ filter: 'github', scope: 'acme/api' });
    expect(s.menu.chip).toBe('GitHub: acme/api');
    TestRenderer.act(() => s.menu.openTrackers());
    tap('Linear (1)');
    expect(s.pick).toEqual({ filter: 'github,linear', scope: '' });
    expect(s.menu.scopeNoun).toBeNull();
  });

  test('rows name their tracker when the shown rows mix and nothing narrows or groups them', () => {
    expect(mount().menu.marks).toBe(true);
    expect(mount({ filter: 'github', scope: '' }).menu.marks).toBe(false);
    expect(mount({ filter: '', scope: '' }, true).menu.marks).toBe(false);
  });
});
