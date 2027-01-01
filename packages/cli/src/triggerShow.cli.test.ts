import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Runs `cast trigger show` and `cast trigger log` against a stub backend holding one invented trigger row.
const root = join(import.meta.dir, '../../..');
const id = 'k'.repeat(32);
const AT = Date.UTC(2026, 11, 27, 21, 14, 0);
const REPORT = 'The invented run looked at three made-up files and filed nothing.';

const show = (args: string[], row: Record<string, unknown> = {}) => run('show', args, row);

async function run(command: 'show' | 'log', args: string[], row: Record<string, unknown>) {
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json([{ _id: id, short_id: 'tr-7', status: 'scheduled', title: 'Invented check', prompt: 'Look at the invented queue', schedule_type: 'once', last_run_at: AT, last_run_summary: REPORT, ...row }]),
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-show-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', command, id, ...args],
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

test('show gives the report as its length and date, and keeps the last run line', async () => {
  const out = await show([], { last_run_failed: true });
  expect(out).toContain(`report    ${REPORT.length} characters, Dec 27 21:14 UTC; --report prints it`);
  expect(out).not.toContain('made-up files');
  expect(out).toMatch(/last run\s+\S+ ago, failed/);
});

test('show --report prints the report', async () => {
  expect(await show(['--report'])).toContain(REPORT);
});

test('show --json leaves the text out unless --report asks for it', async () => {
  const plain = JSON.parse(await show(['--json']));
  expect(plain.last_run_summary).toBeUndefined();
  expect(plain.last_run_report).toEqual({ length: REPORT.length, at: AT });
  const full = JSON.parse(await show(['--json', '--report']));
  expect(full.last_run_summary).toBe(REPORT);
  expect(full.last_run_report).toEqual({ length: REPORT.length, at: AT });
});

test('show with no report has no report line, and --json says null', async () => {
  expect(await show([], { last_run_summary: undefined })).not.toContain('report ');
  expect(JSON.parse(await show(['--json'], { last_run_summary: undefined })).last_run_report).toBeNull();
});

describe.each([['with its session', { last_run_conversation_id: 'j'.repeat(32) }], ['before its session has synced', {}]])('log of a last run %s', (_name, row) => {
  test('gives the report as its length and date; --report prints it', async () => {
    const out = await run('log', [], row);
    expect(out).toContain(`Report: ${REPORT.length} characters, Dec 27 21:14 UTC; --report prints it`);
    expect(out).not.toContain('made-up files');
    expect(await run('log', ['--report'], row)).toContain(REPORT);
  });
});

test('log --json leaves the text out unless --report asks for it', async () => {
  const plain = JSON.parse(await run('log', ['--json'], {}));
  expect('last_run_summary' in plain).toBe(false);
  expect(plain.last_run_report).toEqual({ length: REPORT.length, at: AT });
  expect(JSON.parse(await run('log', ['--json', '--report'], {})).last_run_summary).toBe(REPORT);
});

test('show says "paused, running" for a paused trigger whose run is still going, and plain paused once its lease has lapsed', async () => {
  const first = (out: string) => out.split('\n')[0];
  expect(first(await show([], { status: 'paused', lease_holder: 'dev-a', lease_expires_at: Date.now() + 4 * 60_000 }))).toContain('tr-7  paused, running  Invented check');
  expect(first(await show([], { status: 'paused', lease_holder: 'dev-a', lease_expires_at: Date.now() - 60_000 }))).toContain('tr-7  paused  Invented check');
  expect(first(await show([], { status: 'paused' }))).toContain('tr-7  paused  Invented check');
});
