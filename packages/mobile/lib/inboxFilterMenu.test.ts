import { afterEach, describe, expect, test } from 'bun:test';
import { useInboxStore, chipBucketFilters, chipProjectFilters, type BucketItem, type InboxSession } from '@codecast/web/store/inboxStore';
import { clickBucketChip, clickProjectChip } from '@codecast/web/store/chipFilterClicks';
import { clearedFilterState, countFilterMatches, pickFilterCount } from '@codecast/web/store/filterPreview';
import { filterFace } from '@codecast/web/store/filterFace';
import { clearFilter, filterMenuSections, filterOn, filterRowPills, filterShown, filterSig, inboxPickerOptions, isSortViewMode } from './inboxFilterMenu';

const NOW = Date.now();
const id = (tag: string) => tag.padEnd(32, '0');
const row = (tag: string, extra: Record<string, unknown> = {}): InboxSession => ({
  _id: id(tag),
  session_id: `s-${tag}`,
  user_id: 'me',
  agent_type: 'claude_code',
  title: tag,
  message_count: 4,
  started_at: NOW - 3_600_000,
  updated_at: NOW - 60_000,
  is_idle: true,
  has_pending: false,
  ...extra,
}) as InboxSession;

const LAUNCH = id('lbllaunch');
const BUGS = id('lblbugs');
const EMPTY = id('lblempty');
const buckets: Record<string, BucketItem> = {
  [LAUNCH]: { _id: LAUNCH, name: 'launch', sort_order: 1 } as BucketItem,
  [BUGS]: { _id: BUGS, name: 'bugs', sort_order: 2 } as BucketItem,
  [EMPTY]: { _id: EMPTY, name: 'later', sort_order: 3 } as BucketItem,
};
const rows = [
  row('a', { git_root: '/src/billing', owner_device_id: 'mbp', team_id: 'team1' }),
  row('b', { git_root: '/src/billing', owner_device_id: 'linux', is_private: true }),
  row('c', { git_root: '/src/gateway', owner_device_id: 'mbp', team_id: 'team1' }),
  row('d', { project_path: '/src/web', owner_device_id: 'mbp', team_id: 'team1' }),
];
// 'e' is a subagent nested under 'b': its launch label keeps b's card.
const sub = row('e', { git_root: '/src/billing', owner_device_id: 'linux', is_private: true, parent_conversation_id: id('b') });
const subs = new Map([[id('b'), [sub]]]);
const bucketByConv = { [id('a')]: LAUNCH, [id('c')]: LAUNCH, [id('d')]: BUGS, [id('e')]: LAUNCH };
const labels = [buckets[LAUNCH], buckets[BUGS], buckets[EMPTY]];
const named = (d: string) => d === 'mbp' || d === 'linux';

function seed() {
  useInboxStore.setState({ sessions: Object.fromEntries(rows.map((r) => [r._id, r])), buckets } as never);
  useInboxStore.getState().setChipFilter([], []);
}
afterEach(() => useInboxStore.getState().setChipFilter([], []));

describe('filterMenuSections', () => {
  test('lists the desktop sections in order, single machine and workspace axes kept only when they split', () => {
    seed();
    const sections = filterMenuSections({ state: useInboxStore.getState() as never, countRows: rows, bucketByConv, subsByParent: subs, labels, namedMachine: named });
    expect(sections.map((s) => s.heading)).toEqual(['Workspaces', 'Folders', 'Machines', 'Labels']);
    const labelSection = sections.find((s) => s.heading === 'Labels')!;
    expect(labelSection.rows.map((r) => r.term.id)).toEqual([LAUNCH, BUGS]);
    expect(labelSection.empty).toBe(1);
  });

  test('lists every workspace the viewer is in, one without sessions at 0', () => {
    seed();
    const state = { ...useInboxStore.getState(), teams: [{ _id: 'team1' }, { _id: 'team2' }], currentUser: { _id: 'me' } };
    const sections = filterMenuSections({ state: state as never, countRows: rows, bucketByConv, subsByParent: subs, labels, namedMachine: named });
    expect(sections.find((s) => s.heading === 'Workspaces')!.rows.map((r) => [r.term.id, r.count])).toEqual([['ws:team:team1', 3], ['ws:user:me', 1], ['ws:team:team2', 0]]);
  });

  test('every row counts what the list holds once that row is picked (count parity)', () => {
    seed();
    const sections = filterMenuSections({ state: useInboxStore.getState() as never, countRows: rows, bucketByConv, subsByParent: subs, labels, namedMachine: named, showEmptyLabels: true });
    const all = sections.flatMap((s) => s.rows);
    expect(all.length).toBeGreaterThan(6);
    for (const r of all) {
      useInboxStore.getState().setChipFilter([], []);
      if (r.term.axis === 'label') clickBucketChip(r.term.id);
      else clickProjectChip(r.term.id, r.term.path ?? null);
      const state = useInboxStore.getState();
      expect(filterOn(state as never)).toBe(true);
      expect(countFilterMatches(rows, state as never, bucketByConv, subs)).toBe(r.count);
    }
  });

  test('a pick replaces a filter on the other axis', () => {
    seed();
    clickBucketChip(LAUNCH);
    const billing = { axis: 'project' as const, id: 'billing', path: '/src/billing' };
    expect(pickFilterCount(rows, useInboxStore.getState() as never, bucketByConv, subs, billing)).toBe(2);
    clickProjectChip('billing', '/src/billing');
    expect(useInboxStore.getState().activeBucketFilter ?? null).toBeNull();
    expect(countFilterMatches(rows, useInboxStore.getState() as never, bucketByConv, subs)).toBe(2);
  });

  test('a card counts when only a session nested under it matches, as the list keeps it', () => {
    seed();
    const sections = filterMenuSections({ state: useInboxStore.getState() as never, countRows: rows, bucketByConv, subsByParent: subs, labels, namedMachine: named });
    const launch = sections.find((s) => s.heading === 'Labels')!.rows.find((r) => r.term.id === LAUNCH)!;
    expect(launch.count).toBe(3);
  });

  test('the matcher key moves with every term, exclusion and path, not only the head', () => {
    seed();
    const st = () => useInboxStore.getState();
    const billing = { id: 'billing', path: '/src/billing', exclude: false };
    st().setChipFilter([], [billing]);
    const one = filterSig(st() as never);
    expect(countFilterMatches(rows, st() as never, bucketByConv, subs)).toBe(2);
    st().setChipFilter([], [billing, { id: 'gateway', path: '/src/gateway', exclude: false }]);
    expect(st().activeProjectFilter).toBe('billing');
    expect(filterSig(st() as never)).not.toBe(one);
    expect(countFilterMatches(rows, st() as never, bucketByConv, subs)).toBe(3);
    st().setChipFilter([], [{ ...billing, exclude: true }]);
    expect(filterSig(st() as never)).not.toBe(one);
    st().setChipFilter([], [{ ...billing, path: '/elsewhere/billing' }]);
    expect(filterSig(st() as never)).not.toBe(one);
  });

  test("the team scope is on in the filter: named first, and ⊗ / All sessions turn it off", () => {
    seed();
    const st = () => useInboxStore.getState();
    st().updateClientUI({ inbox_scope: 'team' } as never);
    expect(filterShown(st() as never)).toEqual(["Team's sessions"]);
    expect(filterOn(st() as never)).toBe(true);
    st().setChipFilter([], [{ id: 'billing', path: '/src/billing', exclude: false }]);
    const names = { axis: (k: string) => k, noun: () => 'folder', label: () => undefined };
    expect(filterFace(chipProjectFilters(st()), chipBucketFilters(st()), names, filterShown(st() as never))?.text).toBe("Team's sessions, billing");
    useInboxStore.setState({ showFavorites: true } as never);
    expect(filterShown(st() as never)).toEqual([]);
    useInboxStore.setState({ showFavorites: false } as never);
    clearFilter();
    expect(st().clientState.ui?.inbox_scope).toBe('mine');
    expect(filterOn(st() as never)).toBe(false);
  });

  test('the term in the filter is marked and stays listed', () => {
    seed();
    clickProjectChip('mc:linux', null);
    const sections = filterMenuSections({ state: useInboxStore.getState() as never, countRows: rows, bucketByConv, subsByParent: subs, labels, namedMachine: named });
    const machines = sections.find((s) => s.heading === 'Machines')!;
    expect(machines.rows.find((r) => r.term.id === 'mc:linux')?.selected).toBe(true);
    expect(machines.rows.find((r) => r.term.id === 'mc:linux')?.count).toBe(1);
    expect(filterOn(clearedFilterState(useInboxStore.getState() as never))).toBe(false);
  });
});

// The title's face (useFilterFace reads filterFace, the desktop's rule): a lone
// label that was deleted wears the filter mark, never a colour hashed from no name.
describe('the filter face', () => {
  const names = { axis: (k: string) => k, noun: () => 'folder', label: (bid: string) => (bid === 'live' ? 'billing' : undefined) };
  test('a lone deleted label reads "Deleted label" with no label colour and no kind glyph', () => {
    const face = filterFace([], [{ id: 'gone', exclude: false }], names)!;
    expect(face.text).toBe('Deleted label');
    expect(face.label).toBeUndefined();
    expect(face.axisKey).toBeUndefined();
  });
  test('a lone live label wears its colour; anything more, the first term\'s kind', () => {
    expect(filterFace([], [{ id: 'live', exclude: false }], names)).toMatchObject({ text: 'billing', label: 'billing' });
    expect(filterFace([{ id: 'web', path: null, exclude: true }], [{ id: 'live', exclude: false }], names)).toMatchObject({ text: 'Not web, billing', axisKey: 'web' });
    expect(filterFace([], [], names)).toBeNull();
  });
});

describe('filterRowPills and inboxPickerOptions (web parity)', () => {
  test('pills list non-empty labels then projects/folders, keeping inactive workspaces/machines/empty labels in +N', () => {
    seed();
    const { pills, popoverOnlyCount } = filterRowPills({
      state: useInboxStore.getState() as never,
      countRows: rows,
      bucketByConv,
      labels,
      namedMachine: named,
    });
    expect(pills.map((p) => `${p.term.axis}:${p.term.id}`)).toEqual([
      `label:${LAUNCH}`,
      `label:${BUGS}`,
      'project:billing',
      'project:gateway',
      'project:web',
    ]);
    // 1 empty label + 2 named machines + 2 workspaces = 5 popover-only items
    expect(popoverOnlyCount).toBe(5);
  });

  test('an active machine or workspace pins into the pill row and drops out of +N', () => {
    seed();
    clickProjectChip('mc:linux', null);
    const { pills, popoverOnlyCount } = filterRowPills({
      state: useInboxStore.getState() as never,
      countRows: rows,
      bucketByConv,
      labels,
      namedMachine: named,
    });
    const pinned = pills.find((p) => p.term.id === 'mc:linux');
    expect(pinned).toBeDefined();
    expect(pinned!.selected).toBe(true);
    expect(popoverOnlyCount).toBe(4);
  });

  test('inboxPickerOptions partitions modes into Sort by (recent, time) and Group by in order', () => {
    expect(isSortViewMode('recent')).toBe(true);
    expect(isSortViewMode('time')).toBe(true);
    expect(isSortViewMode('grouped')).toBe(false);
    expect(isSortViewMode('priorities')).toBe(false);
    expect(inboxPickerOptions(['priorities', 'grouped', 'recent', 'time', 'bucket', 'project'])).toEqual({
      sorts: ['recent', 'time'],
      groups: ['priorities', 'grouped', 'bucket', 'project'],
    });
  });
});

