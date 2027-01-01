import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Runs `cast trigger ls` against a stub backend holding invented trigger rows.
const root = join(import.meta.dir, '../../..');
const AT = Date.UTC(2026, 11, 27, 21, 14, 0);
const LONG = 'The invented run read four made-up notes and wrote one line about each, nothing more.';
const FAILED = 'Failed: the invented step timed out';
const rows = [
  { _id: 'a'.repeat(32), short_id: 'tr-1', status: 'scheduled', title: 'Invented one', prompt: 'p1', schedule_type: 'once', last_run_at: AT, last_run_summary: LONG },
  { _id: 'b'.repeat(32), short_id: 'tr-2', status: 'paused', title: 'Invented two', prompt: 'p2', schedule_type: 'once', last_run_at: AT, last_run_failed: true, last_run_summary: FAILED },
  { _id: 'c'.repeat(32), short_id: 'tr-3', status: 'scheduled', title: 'Invented three', prompt: 'p3', schedule_type: 'once' },
];

async function ls(args: string[], served: unknown[] = rows) {
  // Answers as the server does: the rows of the status asked for, else the armed ones (all of them with include_finished).
  const finished = ['completed', 'failed', 'cancelled'];
  const server = Bun.serve({ port: 0, fetch: async (req) => {
    const body: any = await req.json();
    return Response.json((served as any[]).filter((r) => (body.status ? r.status === body.status : body.include_finished || !finished.includes(r.status))));
  } });
  const home = mkdtempSync(join(tmpdir(), 'trigger-ls-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', 'ls', ...args],
      { env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    return out.replace(/\x1b\[[0-9;]*m/g, '');
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test('ls --json gives each row the report length and date, never its text', async () => {
  const out = JSON.parse(await ls(['--json']));
  expect(out.map((r: any) => r.short_id)).toEqual(['tr-1', 'tr-2', 'tr-3']);
  expect(out.map((r: any) => r.last_run_report)).toEqual([{ length: LONG.length, at: AT }, { length: FAILED.length, at: AT }, null]);
  expect(out.every((r: any) => !('last_run_summary' in r))).toBe(true);
  expect(out[1].last_run_failed).toBe(true);
});

test('ls --json --report keeps the text as before, and adds the length and date', async () => {
  const out = JSON.parse(await ls(['--json', '--report']));
  expect(out.map((r: any) => r.last_run_summary)).toEqual([LONG, FAILED, undefined]);
  expect(out[0].last_run_report).toEqual({ length: LONG.length, at: AT });
});

test('ls --long gives the length and date in place of the text, and names the flag once', async () => {
  const out = await ls(['--long']);
  expect(out).toContain(`last report: ${LONG.length} characters, Dec 27 21:14 UTC`);
  expect(out).toContain(`last report: ${FAILED.length} characters, Dec 27 21:14 UTC`);
  expect(out).not.toContain('made-up notes');
  expect(out).not.toContain('timed out');
  expect(out.match(/--report/g)?.length).toBe(1);
  expect(out).toContain('3 trigger(s).');
});

test('ls --long --report prints the first 80 characters as before', async () => {
  const out = await ls(['--long', '--report']);
  expect(out).toContain(`last: ${LONG.slice(0, 80)}`);
  expect(out).toContain(`last: ${FAILED}`);
  expect(out).not.toContain('characters,');
});

test('no report anywhere: no report line and no flag named', async () => {
  const out = await ls(['--long'], [rows[2]]);
  expect(out).not.toContain('last report');
  expect(out).not.toContain('--report');
});

test('the empty list reads as before', async () => {
  expect(await ls(['--long'], [])).toContain('No triggers yet.');
});

// A paused trigger whose run is still going says so, and is found by --status paused and --status running alike.
const NOW = Date.now();
const lease = { lease_holder: 'dev-a', lease_expires_at: NOW + 4 * 60_000 };
const marked = [
  { _id: 'd'.repeat(32), short_id: 'tr-4', status: 'paused', title: 'Invented four', prompt: 'p4', schedule_type: 'once', ...lease },
  { _id: 'e'.repeat(32), short_id: 'tr-5', status: 'paused', title: 'Invented five', prompt: 'p5', schedule_type: 'once' },
  { _id: 'f'.repeat(32), short_id: 'tr-6', status: 'paused', title: 'Invented six', prompt: 'p6', schedule_type: 'once', lease_holder: 'dev-a', lease_expires_at: NOW - 60_000 },
  { _id: '1'.repeat(32), short_id: 'tr-7', status: 'running', title: 'Invented seven', prompt: 'p7', schedule_type: 'once', ...lease },
  { _id: '2'.repeat(32), short_id: 'tr-8', status: 'scheduled', title: 'Invented eight', prompt: 'p8', schedule_type: 'once' },
];
const wordOf = (out: string, id: string) => out.split('\n').find((l) => l.includes(id))?.trim().split(/\s{2,}/)[1];

test('ls says "paused, running" for a paused trigger with a run going, and nothing else changes', async () => {
  const out = await ls([], marked);
  expect(['tr-4', 'tr-5', 'tr-6', 'tr-7', 'tr-8'].map((id) => wordOf(out, id))).toEqual(['paused, running', 'paused', 'paused', 'running', 'scheduled']); // a lapsed lease is no run
});

test('--status paused and --status running both find it, and running finds the running one too', async () => {
  const ids = (out: string) => [...out.matchAll(/tr-\d/g)].map((m) => m[0]);
  expect(ids(await ls(['--status', 'paused'], marked))).toEqual(['tr-4', 'tr-5', 'tr-6']);
  expect(ids(await ls(['--status', 'running'], marked))).toEqual(['tr-4', 'tr-7']);
});

test('--json stays the row as it is, with the lease an agent reads', async () => {
  const out = JSON.parse(await ls(['--json'], marked));
  expect(out[0]).toMatchObject({ short_id: 'tr-4', status: 'paused', lease_holder: 'dev-a', lease_expires_at: NOW + 4 * 60_000 });
});

test('--status names what it found nothing of, and says nothing of "armed" when others are', async () => {
  expect(await ls(['--status', 'running'], marked.filter((r: any) => r.status !== 'running' && !r.lease_holder))).toContain('No running triggers.');
  expect(await ls(['--status', 'failed'], marked)).toContain('No failed triggers.');
  expect(await ls(['--status', 'running'], [marked[1]!, marked[4]!])).not.toContain('armed');
});
