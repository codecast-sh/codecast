import { describe, expect, test } from 'bun:test';
import { candidateItems, firstRowAction, linkRowSpec, moveConfirm, targetLabel } from './projectRepoLinkView';
import { RUN_STALE_MS, repoLinkCandidates } from '@codecast/shared/contracts/projectRepoLink';

const machine = (id: string) => (id === 'box' ? 'Home box' : id);
const NOW = 10 * RUN_STALE_MS;
const link = (over: Record<string, unknown> = {}) => ({ _id: 'l', client_key: 'k', user_id: 'me', project_id: 'p1', repo_key: 'github.com/a/b', updated_at: 1, ...over }) as never;

describe('linkRowSpec', () => {
  test('names the repo key, and says what the move left behind', () => {
    expect(linkRowSpec(link(), machine, NOW)).toMatchObject({ name: 'github.com/a/b', meta: null, moved: 0, canUndo: false });
    expect(linkRowSpec(link({ move_mark: 'move:5', moved_count: 3 }), machine, NOW)).toMatchObject({ moved: 3, canUndo: true, holdsMove: true, running: null });
  });
  test('while a run goes it says how far, and offers no undo; an idle link holds nothing', () => {
    expect(linkRowSpec(link({ move_run: 'moving', run_at: NOW - 1000, move_mark: 'move:5', moved_count: 40 }), machine, NOW)).toMatchObject({ running: 'Moving: 40 so far', canUndo: false, holdsMove: true });
    expect(linkRowSpec(link({ move_run: 'undoing', run_at: NOW - 1000, move_mark: 'move:5', moved_count: 12 }), machine, NOW)).toMatchObject({ running: 'Taking back: 12 left', canUndo: false });
    expect(linkRowSpec(link(), machine, NOW)).toMatchObject({ holdsMove: false, running: null });
  });
  test('a dead run is not progress: the row offers Undo (or the move) again, and a dead run alone holds nothing', () => {
    const dead = NOW - RUN_STALE_MS - 1;
    expect(linkRowSpec(link({ move_run: 'moving', run_at: dead, move_mark: 'move:5', moved_count: 40 }), machine, NOW)).toMatchObject({ running: null, canUndo: true, holdsMove: true, moved: 40 });
    expect(linkRowSpec(link({ move_run: 'undoing', run_at: dead, move_mark: 'move:5', moved_count: 12 }), machine, NOW)).toMatchObject({ running: null, canUndo: true });
    expect(linkRowSpec(link({ move_run: 'moving', run_at: dead }), machine, NOW)).toMatchObject({ running: null, canUndo: false, holdsMove: false });
    expect(linkRowSpec(link({ move_run: 'moving' }), machine, NOW)).toMatchObject({ running: null, holdsMove: false });
  });
  test('a move that died before moving anything leaves no Undo and holds nothing', () => {
    expect(linkRowSpec(link({ move_run: 'moving', run_at: NOW - RUN_STALE_MS - 1, move_mark: 'move:5' }), machine, NOW)).toMatchObject({ canUndo: false, holdsMove: false });
  });
  test('the sheet offers the move only to a project that takes sessions, and the undo either way', () => {
    const idle = linkRowSpec(link(), machine, NOW)!;
    const moved = linkRowSpec(link({ move_mark: 'move:5', moved_count: 3 }), machine, NOW)!;
    const running = linkRowSpec(link({ move_run: 'moving', run_at: NOW - 1000 }), machine, NOW)!;
    expect(firstRowAction(idle, { status: 'active' })).toBe('move');
    expect(firstRowAction(idle, { status: 'done' })).toBeNull();
    expect(firstRowAction(moved, { status: 'done' })).toBe('undo');
    expect(firstRowAction(running, { status: 'active' })).toBeNull();
  });
  test('a remote-less folder is named by path and machine', () => {
    expect(linkRowSpec(link({ repo_key: undefined, device_id: 'box', folder_path: '/s' }), machine, NOW)).toMatchObject({ name: '/s', meta: 'Home box' });
    expect(targetLabel({ kind: 'folder', device_id: 'mac', path: '/x' }, machine)).toEqual({ name: '/x', where: 'mac' });
  });
  test('a row naming nothing is dropped', () => {
    expect(linkRowSpec(link({ repo_key: 'git@github.com:a/b.git' }), machine, NOW)).toBeNull();
  });
});

describe('candidateItems', () => {
  const candidates = repoLinkCandidates([
    { git_remote_url: 'https://github.com/a/b', updated_at: 3, user_id: 'me' },
    { git_remote_url: 'https://github.com/a/held', updated_at: 2, user_id: 'me' },
    { git_root: '/s', owner_device_id: 'box', updated_at: 1, user_id: 'me' },
  ], 'me');
  test('a repo whose holder can still undo its move says so', () => {
    const links = [link({ _id: 'l2', project_id: 'p2', repo_key: 'github.com/a/held', move_mark: 'move:1', moved_count: 2 })];
    const items = candidateItems(candidates, links, 'p1', () => 'Website', machine, NOW);
    expect(items.find((i) => i.label === 'github.com/a/held')?.detail).toBe('undo its move first');
  });
  test('a dead run on the holder lets its repo be taken over, a live one does not', () => {
    const held = (run_at: number) => [link({ _id: 'l2', project_id: 'p2', repo_key: 'github.com/a/held', move_run: 'moving', run_at })];
    const detail = (run_at: number) => candidateItems(candidates, held(run_at), 'p1', () => 'Website', machine, NOW).find((i) => i.label === 'github.com/a/held')?.detail;
    expect(detail(NOW - 1000)).toBe('undo its move first');
    expect(detail(NOW - RUN_STALE_MS - 1)).toBe('in Website');
  });
  test('leaves out what this project holds and says which project holds the rest', () => {
    const links = [link(), link({ _id: 'l2', project_id: 'p2', repo_key: 'github.com/a/held' })];
    const items = candidateItems(candidates, links, 'p1', (id) => (id === 'p2' ? 'Website' : undefined), machine, NOW);
    expect(items.map((i) => [i.label, i.detail])).toEqual([['github.com/a/held', 'in Website'], ['/s', 'Home box']]);
  });
});

describe('moveConfirm', () => {
  test('names the server count, the repo and the way back', () => {
    const c = moveConfirm({ count: 2, capped: false }, 'github.com/a/b', 'Mobile app');
    expect(c).toMatchObject({ title: 'Move 2 sessions?', confirm: 'Move', blocked: false });
    expect(c.message).toContain('Undo move');
    expect(moveConfirm({ count: 1, capped: false }, 'r', 'P').title).toBe('Move 1 session?');
  });
  test('a count that stopped at its cap says so', () => {
    expect(moveConfirm({ count: 1000, capped: true }, 'r', 'P').title).toBe('Move 1000+ sessions?');
  });
  test('with nothing to move there is nothing to confirm', () => {
    expect(moveConfirm({ count: 0, capped: false }, 'r', 'P')).toMatchObject({ blocked: true, confirm: 'OK' });
  });
});
