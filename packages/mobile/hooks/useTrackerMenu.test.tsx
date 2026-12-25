// The Tracker rows of the Tasks sheet, driven the way a person drives them:
// the sheets are read from the popup queue, a tap runs the row's onPress as
// PopupHost does: after the sheet has gone, or at once in one that stays. The sources the workspace holds are
// stood in for; everything else is the real hook and the real popups.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

let sources: unknown[] = [];
mock.module('@codecast/web/hooks/useSyncIssueSyncSources', () => ({ useTrackerSources: () => sources }));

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
/** Runs the tapped row as PopupHost does: a sheet that stays is drawn again, any other goes first. */
function tap(label: RegExp | string) {
  const sheet = top()!;
  const item = sheet.items.find((i) => (typeof label === 'string' ? i.label === label : label.test(i.label)))!;
  TestRenderer.act(() => {
    if (!sheet.redraw) return popups.closePopup((sheet as unknown as { id: number }).id, item.onPress);
    item.onPress();
    sheet.items = sheet.redraw();
  });
}

/** What PopupHost does for a sheet that follows its rows: it listens while it is mounted. Returns what it drew and how often. */
function mountSheet() {
  const sheet = top()!;
  const seen = { redraws: 0, stop: () => {}, labels: () => sheet.items.map((i) => i.label) };
  seen.stop = sheet.subscribe!(() => { seen.redraws += 1; sheet.items = sheet.redraw!(); });
  return seen;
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

  test('a tap picks a tracker, the sheet stays with it checked, a second tap picks another', () => {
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

  test('the sheet shows what synced while it was open once it draws again', () => {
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
    expect(top()!.items.map((i) => !!i.selected)).toEqual([true, false, false, false]);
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
    expect(top()).toBeUndefined(); // one place at a time: that sheet goes with the tap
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

  test('an open sheet draws again when the counts it shows change, with no tap', () => {
    rows = [own, gh('acme/api')];
    const s = mount();
    TestRenderer.act(() => s.menu.openTrackers());
    const sheet = mountSheet();
    expect(sheet.labels()).toEqual(['Any', 'codecast (1)', 'GitHub (1)']);
    rows = ALL;
    s.redraw();
    expect(sheet.redraws).toBe(1);
    expect(sheet.labels()).toEqual(['Any', 'codecast (1)', 'GitHub (2)', 'Linear (1)']);
  });

  test('a change to a task field the sheet does not show redraws nothing', () => {
    const s = mount();
    TestRenderer.act(() => s.menu.openTrackers());
    const sheet = mountSheet();
    // The same rows, each a new object with another title, identifier and id: nothing the sheet draws.
    rows = ALL.map((r) => ({ ...r, id: `${r.id}-edited`, title: 'edited', ...(r.external ? { external: { ...r.external, identifier: 'X-1' } } : {}) })) as typeof ALL;
    s.redraw();
    expect(sheet.redraws).toBe(0);
  });

  test('nothing listens while the sheet is closed, and a closed sheet is not drawn again', () => {
    const s = mount();
    TestRenderer.act(() => s.menu.openTrackers());
    const sheet = mountSheet();
    sheet.stop(); // PopupHost unmounts the sheet: Done, a tap outside, the app lock
    rows = [own];
    s.redraw();
    expect(sheet.redraws).toBe(0);
  });
});
