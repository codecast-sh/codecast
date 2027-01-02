// A layout saved on the desktop, opened on the phone: its workspace, filter,
// views and page, with the desktop's own arrangement left alone.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chipBucketFilters, chipProjectFilters, useInboxStore } from '@codecast/web/store/inboxStore';
import { captureViews, captureWorkbench } from '@codecast/web/store/workbench';
import { createWorkspace } from '@codecast/web/store/workspace';
import { isLayoutOn, layoutRoute, openLayout } from './savedLayouts';

const UNION = 'a'.repeat(32), CODECAST = 'b'.repeat(32), GONE = 'c'.repeat(32);
const get = () => useInboxStore.getState();
const ui = () => get().clientState.ui as any;
/** The mirror and the canonical pointer. */
const active = () => [ui().active_team_id, (get().currentUser as any).active_team_id];
/** A split, zen desktop with nothing in its sidebar pinned but Tasks. */
const layout = (workspace: string | null, extra: object = {}, row: object = {}) => ({
  _id: 'v', name: 'Desk', page: 'workspace', is_mine: true, created_at: 1, updated_at: 1,
  prefs: {
    ...captureWorkbench(createWorkspace(), { path: '/inbox', workspace, zen: true, navSections: { tasks: true } }),
    stage: { type: 'split', id: 's', dir: 'row', sizes: [50, 50], children: [{ type: 'leaf', id: 'l', path: '/priorities' }, { type: 'leaf', id: 'r', path: '/inbox' }] },
    ...extra,
  },
  ...row,
}) as any;

beforeEach(() => {
  useInboxStore.setState({
    tabs: [], activeTabId: null, workspace: createWorkspace(), activeWorkbenchId: null, buckets: { b1: { _id: 'b1', name: 'triage' } },
    teams: [{ _id: UNION, name: 'Union' }, { _id: CODECAST, name: 'Codecast' }], currentUser: { _id: 'u1', active_team_id: CODECAST },
    clientState: { ui: { active_team_id: CODECAST, nav_sections: { chat: true }, inbox_group: 'status' } },
  } as any);
});
afterEach(() => {
  const real = useInboxStore.getInitialState();
  useInboxStore.setState({ tabs: [], workspace: real.workspace, activeWorkbenchId: null, buckets: real.buckets, teams: [], currentUser: real.currentUser, clientState: real.clientState } as any);
  get().setChipFilter([], []);
});

test('opens in its team, and in Personal, through both pointers', () => {
  expect(openLayout(layout(UNION))).toEqual({ route: '/(tabs)/inbox', reachable: true });
  expect(active()).toEqual([UNION, UNION]);
  openLayout(layout(null));
  expect(active()).toEqual([undefined, undefined]);
});

test('a workspace the viewer is not in leaves them where they are and says so', () => {
  expect(openLayout(layout(GONE)).reachable).toBe(false);
  expect(active()).toEqual([CODECAST, CODECAST]);
});

test('restores every filter term and page view, and a layout without them clears both', () => {
  const filter = { labels: [{ id: 'theirs', name: 'triage', exclude: true }], projects: [{ id: 'web', path: '/x/web', exclude: false }, { id: 'mc:m1', path: null, exclude: false }] };
  openLayout(layout(CODECAST, { filter, views: captureViews({ inbox_group: 'project', inbox_scope: 'team' }) }));
  expect(chipBucketFilters(get())).toEqual([{ id: 'b1', exclude: true }]);
  expect(chipProjectFilters(get()).map((t) => t.id)).toEqual(['web', 'mc:m1']);
  expect([ui().inbox_group, ui().inbox_scope]).toEqual(['project', 'team']);

  openLayout(layout(CODECAST, { views: captureViews({}) }));
  expect([...chipBucketFilters(get()), ...chipProjectFilters(get())]).toEqual([]);
  expect([ui().inbox_group, ui().inbox_scope]).toEqual([undefined, undefined]);
});

test("writes nothing of the desktop's arrangement, and leaves the layout as saved", () => {
  const v = layout(CODECAST);
  const saved = JSON.stringify(v);
  const { workspace, tabs } = get();
  openLayout(v);
  expect(get().workspace).toBe(workspace);
  expect(get().tabs).toBe(tabs);
  expect(ui()).toEqual({ active_team_id: CODECAST, nav_sections: { chat: true }, inbox_group: 'status' });
  expect(JSON.stringify(v)).toBe(saved);
});

test('is on until the filter or the workspace moves', () => {
  const v = layout(CODECAST);
  expect(isLayoutOn(get(), v)).toBe(false);
  openLayout(v);
  expect(isLayoutOn(get(), v)).toBe(true);
  get().setChipFilter([{ id: 'b1', exclude: false }], []);
  expect(isLayoutOn(get(), v)).toBe(false);
  get().setChipFilter([], []);
  get().updateClientUI({ active_team_id: UNION } as any);
  expect(isLayoutOn(get(), v)).toBe(false);
});

test("opens the phone's screen for the layout's page, else the inbox", () => {
  for (const [path, route] of [
    ['/inbox', '/(tabs)/inbox'], [undefined, '/(tabs)/inbox'], ['/conversation/abc', '/(tabs)/inbox'], ['/sessions-map-nowhere', '/(tabs)/inbox'],
    ['/tasks?status=open', '/(tabs)/tasks?segment=tasks'], ['/docs', '/(tabs)/tasks?segment=docs'], ['/priorities', '/priorities'], ['/decisions', '/decisions'],
  ] as const) expect([path, layoutRoute(path)]).toEqual([path, route]);
  expect(layoutRoute('/priorities', true)).toBe('/(tabs)/pinned');
});
