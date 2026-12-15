import { describe, expect, it } from 'bun:test';
import { priorityInboxSig, priorityInboxView } from './inboxPriorities';
import { rankTitle, workspaceMarkOf } from '@codecast/web/store/priorityOrder';
import { resolveInboxViewMode } from '@codecast/web/store/inboxStore';

// The phone's inbox, lens bar and drawer read the view through the same resolver as the web.
describe('the inbox view mode on the phone', () => {
  it('reads a stored Priorities view as the grouped one where the workspace has Priorities off', () => {
    const at = (priorities: boolean) => ({
      teams: [{ _id: 't1', features: { priorities } }],
      clientState: { ui: { inbox_view_mode: 'priorities' as const, active_team_id: 't1' } },
    });
    expect(resolveInboxViewMode(at(true))).toBe('priorities');
    expect(resolveInboxViewMode(at(false))).toBe('grouped');
  });
});

// A priority the pass slotted at `ai_rank`; its rank is its place among its owner's active ones.
const priority = (_id: string, ai_rank: number, user_id = 'me') => ({
  _id, short_id: `pri-${_id}`, title: `${_id} title`, ai_rank, person_pos: null, workspace: 'team:t1', last_active_at: 0, user_id, status: 'active' as const, mine: user_id === 'me', counts: { critical_done: 0, critical_total: 2 },
});
const PRIORITIES = {
  p1: priority('p1', 1),
  p2: priority('p2', 2),
  theirs: priority('theirs', 1, 'someone'),
};
// The viewer's personal #1, in another workspace than the active team t1.
const RANKS = { personal: { _id: 'personal', workspace: 'user:me', rank: 1, short_id: 'pri-9', title: 'Personal goal' } };
const row = (_id: string, priority_id?: string) => ({ _id, priority_id });
const state = (viewer: string | null = 'me', sessions: Record<string, ReturnType<typeof row>> = {}) => ({
  priorities: PRIORITIES as any, priorityRanks: RANKS, sessions, currentUser: viewer ? { _id: viewer } : null, clientState: { ui: { active_team_id: 't1' } },
});

describe('priorityInboxView', () => {
  const view = priorityInboxView(state());

  it("sorts a section by rank in any workspace, this workspace's first on a tie, the rest after in the order they had", () => {
    const rows = [
      row('none-a'),
      row('p2-s1', 'p2'),
      row('teammate', 'theirs'),
      row('personal', 'personal'),
      row('p1-s2', 'p1'),
      row('not-loaded', 'not-loaded'),
      row('p1-s1', 'p1'),
      row('none-b'),
    ];
    expect(view.sort(rows).map((r) => r._id)).toEqual(['p1-s2', 'p1-s1', 'personal', 'p2-s1', 'none-a', 'teammate', 'not-loaded', 'none-b']);
  });

  it('labels a ranked row with its rank, title and other workspace, and every other row with nothing', () => {
    expect(view.rankOf(row('a', 'p1'))).toEqual({ rank: 1, workspace: null, shortId: 'pri-p1', title: 'p1 title', own: false });
    expect(view.rankOf(row('b', 'p2'))).toEqual({ rank: 2, workspace: null, shortId: 'pri-p2', title: 'p2 title', own: false });
    const personal = view.rankOf(row('c', 'personal'))!;
    expect(personal).toEqual({ rank: 1, workspace: 'user:me', shortId: 'pri-9', title: 'Personal goal', own: false });
    expect(rankTitle(personal, workspaceMarkOf(personal.workspace!, [], 'me'))).toBe('Your priority #1: Personal goal in your personal workspace');
    expect(view.rankOf(row('d', 'not-loaded'))).toBeNull();
    expect(view.rankOf(row('e', 'theirs'))).toBeNull();
    expect(view.rankOf(row('f'))).toBeNull();
  });

  it("outside the Priorities view labels off the live ranks, never a cached row: no stale rank or title, no retired priority", () => {
    // The phone feeds `priorities` only while the Priorities view is up, so elsewhere its rows can be old.
    const live = { ...RANKS, p1: { _id: 'p1', workspace: 'team:t1', rank: 3, short_id: 'pri-p1', title: 'Renamed since' } };
    const elsewhere = priorityInboxView({ ...state(), priorityRanks: live }, false);
    expect(elsewhere.rankOf(row('a', 'p1'))).toEqual({ rank: 3, workspace: null, shortId: 'pri-p1', title: 'Renamed since', own: false });
    // p2 is cached but no longer among the live ranks (retired): no tag.
    expect(elsewhere.rankOf(row('b', 'p2'))).toBeNull();
    // In the Priorities view the fed rows win, so a move paints at once.
    expect(priorityInboxView({ ...state(), priorityRanks: live }, true).rankOf(row('a', 'p1'))).toEqual({ rank: 1, workspace: null, shortId: 'pri-p1', title: 'p1 title', own: false });
  });

  it("names a team's workspace by the team and its icon", () => {
    expect(workspaceMarkOf('team:t2', [{ _id: 't2', name: 'Union', icon: 'flame', icon_color: 'orange' }], 'me')).toEqual({ personal: false, name: 'Union', icon: 'flame', color: 'orange' });
  });

  it("wakes on a session's priority link, so a moved session re-sorts", () => {
    const before = { a: row('a', 'p2'), b: row('b', 'p1') };
    const after = { ...before, a: row('a', 'p1'), b: row('b', 'p2') };
    const sig = (sessions: Record<string, ReturnType<typeof row>>) => priorityInboxSig(state('me', sessions));
    expect(sig(after)).not.toBe(sig(before));
    // A field the order does not read leaves it asleep.
    expect(sig({ ...before, a: { ...before.a, title: 'renamed' } as any })).toBe(sig(before));
    // A renamed priority wakes it: the tags name it.
    const renamed = { ...state('me', before), priorities: { ...PRIORITIES, p1: { ...PRIORITIES.p1, title: 'Renamed' } } as any };
    expect(priorityInboxSig(renamed)).not.toBe(sig(before));
    expect(view.sort(Object.values(before)).map((r) => r._id)).toEqual(['b', 'a']);
    expect(view.sort(Object.values(after)).map((r) => r._id)).toEqual(['a', 'b']);
  });

  it('labels rows in every view but sorts only in the Priorities view', () => {
    // Outside the Priorities view labels come off the live ranks (see the cached-row case above).
    const labelsOnly = priorityInboxView({ ...state(), priorityRanks: { ...RANKS, p1: { _id: 'p1', workspace: 'team:t1', rank: 1, short_id: 'pri-p1', title: 'p1 title' } } }, false);
    const rows = [row('none'), row('p2-s1', 'p2'), row('p1-s1', 'p1')];
    expect(labelsOnly.sort(rows)).toBe(rows);
    expect(labelsOnly.rankOf(row('a', 'p1'))?.rank).toBe(1);
  });

  it('places nothing without a viewer', () => {
    const anon = priorityInboxView(state(null));
    const rows = [row('x'), row('y', 'p1')];
    expect(anon.sort(rows).map((r) => r._id)).toEqual(['x', 'y']);
    expect(anon.rankOf(row('y', 'p1'))).toBeNull();
  });
});

// The viewer's own enabled mod publishes workspace handicaps (web store/priorityOrder publishedHandicaps), fed on the
// phone by the same queries as web (hooks/useSyncWorkspaceData): the tags read "#1 +3" and the sort reads rank + handicap.
describe('priorityInboxView while a mod publishes handicaps', () => {
  const published = (enabled: boolean) => ({
    ...state(),
    mods: { m1: { enabled } },
    modState: { r1: { _id: 'r1', mod_id: 'm1', user_id: 'me', key: 'priority_handicaps', value: { 'team:t1': 1, 'user:me': 3 }, updated_at: 1 } },
  });

  it("labels each rank with its workspace's handicap, and sorts by rank + handicap", () => {
    const view = priorityInboxView(published(true));
    expect(view.rankOf(row('a', 'p1'))).toEqual({ rank: 1, workspace: null, shortId: 'pri-p1', title: 'p1 title', own: false, handicap: 1 });
    expect(view.rankOf(row('c', 'personal'))?.handicap).toBe(3);
    // Weighted: p1 2, p2 3, personal 4.
    const rows = [row('personal', 'personal'), row('p2-s1', 'p2'), row('p1-s1', 'p1')];
    expect(view.sort(rows).map((r) => r._id)).toEqual(['p1-s1', 'p2-s1', 'personal']);
  });

  it('reads as it always did once the mod is off', () => {
    const view = priorityInboxView(published(false));
    expect(view.rankOf(row('a', 'p1'))).toEqual({ rank: 1, workspace: null, shortId: 'pri-p1', title: 'p1 title', own: false });
    const rows = [row('personal', 'personal'), row('p2-s1', 'p2'), row('p1-s1', 'p1')];
    expect(view.sort(rows).map((r) => r._id)).toEqual(['p1-s1', 'personal', 'p2-s1']);
    expect(priorityInboxSig(published(true))).not.toBe(priorityInboxSig(published(false)));
  });
});
