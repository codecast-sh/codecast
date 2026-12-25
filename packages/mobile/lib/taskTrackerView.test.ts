import { describe, expect, test } from 'bun:test';
import {
  rowsOnScreen, scopeAfterPick, scopeChoices, toggleTracker, trackerChipLabel, trackerChoices, trackerGroupKey, trackerGroupOrder,
} from './taskTrackerView';
import { rowTrackerMarks } from '@codecast/web/lib/taskTracker';

const own = { id: 'own' };
const gh = (repo: string) => ({ id: `gh-${repo}`, external: { provider: 'github', repo } });
const lin = (team_key: string) => ({ id: `lin-${team_key}`, external: { provider: 'linear', team_key, team_id: `t-${team_key}` } });
const sources = [
  { external_id: 'acme/api', provider: 'github', kind: 'github_repo', name: 'acme/api' },
  { external_id: 'acme/web', provider: 'github', kind: 'github_repo', name: 'acme/web' },
];

describe('the trackers the sheet offers', () => {
  test('none while the workspace uses no tracker beside codecast', () => {
    expect(trackerChoices({ rows: [own], sources: [], counted: [own], filter: '' })).toEqual([]);
  });

  test('a source offers its tracker even before it has a task, in the shared order with codecast first', () => {
    const got = trackerChoices({ rows: [own], sources: [{ provider: 'linear' }, { provider: 'github' }], counted: [own], filter: '' });
    expect(got.map((c) => c.key)).toEqual(['codecast', 'github', 'linear']);
    expect(got.map((c) => c.label)).toEqual(['codecast', 'GitHub', 'Linear']);
  });

  test('a row still carrying a provider keeps its tracker once the source is gone', () => {
    expect(trackerChoices({ rows: [gh('a/b')], sources: [], counted: [gh('a/b')], filter: '' }).map((c) => c.key)).toEqual(['codecast', 'github']);
  });

  test('each tracker counts the rows the other filters leave, and the picked ones are checked', () => {
    const counted = [own, own, gh('a/b'), lin('ENG')];
    const got = trackerChoices({ rows: counted, sources: [], counted, filter: 'github' });
    expect(got.map((c) => [c.key, c.count, c.selected])).toEqual([['codecast', 2, false], ['github', 1, true], ['linear', 1, false]]);
  });

  test('a pick the workspace no longer uses stays listed, so it can be cleared', () => {
    const got = trackerChoices({ rows: [own], sources: [], counted: [own], filter: 'linear' });
    expect(got.map((c) => [c.key, c.selected])).toEqual([['linear', true]]);
  });
});

describe('a tap on a tracker', () => {
  test('adds it to the pick or takes it off, keeping the shared order', () => {
    expect(toggleTracker('', 'linear')).toBe('linear');
    expect(toggleTracker('linear', 'github')).toBe('github,linear');
    expect(toggleTracker('github,linear', 'github')).toBe('linear');
    expect(toggleTracker('github', 'github')).toBe('');
    expect(toggleTracker('github', 'codecast')).toBe('codecast,github');
  });

  test('the narrowed place stays only while the same one tracker is the only pick', () => {
    expect(scopeAfterPick('github', 'github', 'acme/api')).toBe('acme/api');
    expect(scopeAfterPick('github', 'github,linear', 'acme/api')).toBe('');
    expect(scopeAfterPick('github,linear', 'github', 'acme/api')).toBe('');
    expect(scopeAfterPick('', 'github', 'acme/api')).toBe('');
  });
});

describe('narrowing one tracker to a place', () => {
  const rows = [gh('acme/api'), gh('acme/api'), gh('acme/web'), own];

  test('offered only for exactly one picked tracker, named by what its sources are', () => {
    expect(scopeChoices({ rows, sources, counted: rows, filter: '', scope: '' })).toBeNull();
    expect(scopeChoices({ rows, sources, counted: rows, filter: 'github,linear', scope: '' })).toBeNull();
    const got = scopeChoices({ rows, sources, counted: rows, filter: 'github', scope: '' })!;
    expect(got.noun).toBe('Repository');
    expect(got.choices.map((c) => [c.key, c.count, c.selected])).toEqual([['acme/api', 2, false], ['acme/web', 1, false]]);
  });

  test('codecast, or a tracker with nowhere to look, offers no place', () => {
    expect(scopeChoices({ rows, sources, counted: rows, filter: 'codecast', scope: '' })).toBeNull();
    expect(scopeChoices({ rows: [lin('')], sources: [], counted: [], filter: 'linear', scope: '' })).toBeNull();
  });

  test('the chosen place is checked, and one the rows no longer record is still listed', () => {
    expect(scopeChoices({ rows, sources, counted: rows, filter: 'github', scope: 'acme/web' })!.choices.filter((c) => c.selected).map((c) => c.key)).toEqual(['acme/web']);
    const stale = scopeChoices({ rows, sources, counted: rows, filter: 'github', scope: 'gone/repo' })!;
    expect(stale.choices[0]).toEqual({ key: 'gone/repo', label: 'gone/repo', count: 0, selected: true });
  });
});

describe('the chip', () => {
  const rows = [gh('acme/api')];

  test('names every picked tracker, and says nothing with none', () => {
    expect(trackerChipLabel({ filter: '', scope: '', rows, sources })).toBe('');
    expect(trackerChipLabel({ filter: 'github,linear', scope: '', rows, sources })).toBe('GitHub, Linear');
  });

  test('one tracker names its place by the name the source gives it', () => {
    expect(trackerChipLabel({ filter: 'github', scope: 'acme/api', rows, sources })).toBe('GitHub: acme/api');
    expect(trackerChipLabel({ filter: 'github', scope: 'gone/repo', rows, sources })).toBe('GitHub: gone/repo');
    expect(trackerChipLabel({ filter: 'linear', scope: '0b1c2d3e-aaaa-bbbb-cccc-0123456789ab', rows, sources })).toBe('Linear: Removed project');
  });

  test('a place does not show beside several trackers', () => {
    expect(trackerChipLabel({ filter: 'github,linear', scope: 'acme/api', rows, sources })).toBe('GitHub, Linear');
  });
});

describe('grouping by tracker', () => {
  test('files a task under its tracker, codecast for one with none', () => {
    expect(trackerGroupKey(own)).toBe('codecast');
    expect(trackerGroupKey(lin('ENG'))).toBe('linear');
  });

  test('lists the groups in the shared provider order, codecast first, unknown last', () => {
    expect(trackerGroupOrder(['zzz', 'kaneo', 'linear', 'github', 'codecast'])).toEqual(['codecast', 'github', 'linear', 'kaneo', 'zzz']);
  });
});

describe('rows held back', () => {
  test('a completed row nobody sees does not make the list a mixed one', () => {
    const rows = [{ ...own, status: 'open' }, { ...gh('acme/api'), status: 'done' }];
    const marks = (hidden: string[]) => rowTrackerMarks(rowsOnScreen(rows, hidden), { grouped: false, picked: 0 });
    expect(marks(['done', 'dropped'])).toBeUndefined();
    expect(marks([])).toBe(true);
  });
});
