import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = join(import.meta.dir, '../../..');
// Longer than a short id, so the CLI takes it as the trigger's own id with no lookup.
const TASK_ID = 'k57abcdefghijklmnopqrstuvwx';

const edit = (revision: number, title: string, before: object = {}) => ({
  revision, actor_name: 'Owner', source: 'cli', changed_fields: ['title', ...Object.keys(before)], before: { title, ...before }, created_at: revision,
});
const base = { short_id: 'tr-1', title: 'Now' };
// Four edits in two pages, as the backend sends a history too long for one.
const NEWEST = { ...base, current: { title: 'Now' }, edit_count: 4, next_before: 3, revisions: [edit(3, 'Third', { target_conversation_id: 'conv-a' }), edit(4, 'Fourth')], conversation_short_ids: { 'conv-a': 'jxnewer' } };
const OLDER = { ...base, current: { title: 'Now' }, revisions: [edit(1, 'First'), edit(2, 'Second', { target_conversation_id: 'conv-b' })], conversation_short_ids: { 'conv-b': 'jxolder' } };

async function history(args: string[], answer: (before?: number) => object) {
  const asked: Array<number | undefined> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (new URL(req.url).pathname !== '/cli/tasks/history') return Response.json({ error: 'unexpected' }, { status: 404 });
      const { before } = await req.json() as { before?: number };
      asked.push(before);
      return Response.json(answer(before));
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-history-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', 'history', TASK_ID, ...args],
      { env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out: out.replace(/\x1b\[[0-9;]*m/g, ''), err, asked };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}
const paged = (before?: number) => (before === undefined ? NEWEST : OLDER);
const versions = (out: string) => [...out.matchAll(/^v(\d+) -> v\d+/gm)].map((m) => Number(m[1]));

test('trigger history shows the newest page and how many edits are older', async () => {
  const r = await history([], paged);
  expect(r).toMatchObject({ code: 0, err: '', asked: [undefined] });
  expect(r.out).toContain('v5, 4 edit(s)');
  expect(versions(r.out)).toEqual([4, 3]);
  expect(r.out).toContain('2 older edit(s): cast trigger history tr-1 --all');
}, 30_000);

test('trigger history --all walks every page, and an edit across two pages reads whole', async () => {
  const r = await history(['--all'], paged);
  expect(r).toMatchObject({ code: 0, err: '', asked: [undefined, 3] });
  expect(versions(r.out)).toEqual([4, 3, 2, 1]);
  expect(r.out).toContain('title: Second -> Third');
  expect(r.out).toContain('target_conversation_id: jxolder -> jxnewer');
  expect(r.out).not.toContain('older edit(s)');
}, 30_000);

test('trigger history reads a backend from before the pages, and a trigger never edited', async () => {
  const old = await history([], () => ({ ...base, current: { title: 'Now' }, revisions: [edit(1, 'First'), edit(2, 'Second')] }));
  expect(old.out).toContain('v3, 2 edit(s)');
  expect(versions(old.out)).toEqual([2, 1]);
  const none = await history([], () => ({ ...base, current: { title: 'Now' }, edit_count: 0, revisions: [] }));
  expect(none.out).toContain('Never edited');
}, 60_000);
