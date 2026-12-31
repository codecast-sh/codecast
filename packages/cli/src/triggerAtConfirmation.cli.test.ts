import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Each test starts whole CLI processes, which take seconds apiece on a busy
// host. Their own 20 s limit is the one that should end a hung one.
setDefaultTimeout(60_000);

const root = join(import.meta.dir, '../../..');

// Runs `cast trigger add` against a stub backend and returns what it printed.
async function triggerAdd(args: string[], env: Record<string, string> = {}) {
  let body: unknown;
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (new URL(req.url).pathname === '/cli/tasks/create') body = await req.json();
      return Response.json({ task_id: 'task-abcdefgh', short_id: 'tr-7' });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-add-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(
    join(home, '.codecast', 'config.json'),
    JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }),
  );
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', 'add', 'Check the build', '--parent', 'jx7297y', ...args],
      { env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1', ...env }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, body, out: out.replace(/\x1b\[[0-9;]*m/g, ''), err };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test('trigger add --at confirms the time it will run, not "queued now"', async () => {
  const r = await triggerAdd(['--at', '2099-01-02T03:04:00Z']);
  expect(r.code).toBe(0);
  expect(r.out).not.toContain('queued now');
  expect(r.out).toContain('Trigger tr-7 at ');
  expect(r.out).toMatch(/Trigger tr-7 at .*2099.*: Check the build/);
});

test('trigger add --in and a bare add keep their confirmations', async () => {
  expect((await triggerAdd(['--in', '2h'])).out).toContain('Trigger tr-7 in 2h:');
  expect((await triggerAdd([])).out).toContain('Trigger tr-7 queued now:');
});

// A bare --at is read on the machine's clock, so the receipt has to say whose
// clock: "5:10 PM" on a UTC server is 10:40 PM for the person who typed it.
test('the --at confirmation names the time zone it was read in', async () => {
  const utc = await triggerAdd(['--at', '2099-01-02T03:04:00Z'], { TZ: 'UTC' });
  expect(utc.code).toBe(0);
  expect(utc.out).toMatch(/Trigger tr-7 at .*3:04.*UTC: Check the build/);

  const east = await triggerAdd(['--at', '2099-01-02T03:04:00Z'], { TZ: 'Asia/Tokyo' });
  expect(east.code).toBe(0);
  expect(east.out).toMatch(/Trigger tr-7 at .*12:04.*GMT\+9: Check the build/);
});

test('--at help says a time with no zone is read in this machine\'s time zone', async () => {
  for (const sub of ['add', 'update']) {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', sub, '--help'],
      { env: { PATH: process.env.PATH!, HOME: tmpdir(), NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(out.replace(/\s+/g, ' ')).toContain("with no zone is read in this machine's time zone");
  }
});

test('trigger add sends a watch only with a recurring precheck', async () => {
  const valid = await triggerAdd(['--every', '5m', '--watch', '--precheck', 'exit 1']);
  expect(valid.body).toMatchObject({ watch: true, precheck: 'exit 1', interval_ms: 300_000 });
  for (const args of [['--every', '5m'], ['--in', '5m', '--precheck', 'exit 0']]) {
    const invalid = await triggerAdd(['--watch', ...args]);
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain('--watch requires');
    expect(invalid.body).toBeUndefined();
  }
});
