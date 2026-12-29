import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Each test starts whole CLI processes, which take seconds apiece on a busy
// host. Their own 20 s limit is the one that should end a hung one.
setDefaultTimeout(60_000);

const root = join(import.meta.dir, '../../..');
// Longer than a short id, so the CLI takes it as the trigger's own id with no lookup.
const TASK_ID = 'k57abcdefghijklmnopqrstuvwx';

// Runs `cast trigger update` against a stub backend that refuses the edit,
// naming the trigger's status the way /cli/tasks/update does (or not at all,
// as a server older than that field answers).
async function refusedUpdate(status: string | undefined) {
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/cli/tasks/update') return Response.json({ success: false, changed: [], ...(status ? { status } : {}) });
      return Response.json({ error: `unexpected ${url.pathname}` }, { status: 404 });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-refusal-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', 'update', TASK_ID, '--in', '2h'],
      { env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, err };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

// A once trigger the run already completed refused `--in 2h` and pointed at
// `cast trigger complete --again-in`, which an ended trigger refuses too
// (jx7b9eg:2375-2377).
test('an ended trigger is told to arm a new one, never to complete again', async () => {
  const r = await refusedUpdate('completed');
  expect(r.code).toBe(1);
  expect(r.err).toContain('it is completed');
  expect(r.err).toContain('cast trigger add');
  expect(r.err).not.toContain('cast trigger complete');
});

test('a running trigger keeps the --again-in hint', async () => {
  const r = await refusedUpdate('running');
  expect(r.code).toBe(1);
  expect(r.err).toContain('it is running');
  expect(r.err).toContain(`cast trigger complete ${TASK_ID} --again-in 30m`);
});

test('a server that names no status gets the message covering both', async () => {
  const r = await refusedUpdate(undefined);
  expect(r.code).toBe(1);
  expect(r.err).toContain('only a scheduled or paused trigger takes this edit');
});
