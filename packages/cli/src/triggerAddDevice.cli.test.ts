import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Beside a file that starts twenty commands at once, one start takes over bun's 5 seconds; each command has 20 of its own.
setDefaultTimeout(30_000);

const root = join(import.meta.dir, '../../..');
const MAC = 'a1b2c3d4-0000-4000-8000-000000000001';

// Runs `cast trigger add --device studio` in `<home>/src/app` against a stub
// backend whose other machine has the given projects.
async function triggerAdd(roots: string[], args: string[]) {
  let body: any;
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/query') {
        return Response.json({ status: 'success', value: [{ device_id: MAC, label: 'studio', online: true, local_project_roots: roots }], logLines: [] });
      }
      if (url.pathname === '/cli/tasks/create') body = await req.json();
      return Response.json({ task_id: 'task-abcdefgh', short_id: 'tr-7' });
    },
  });
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'trigger-add-device-')));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', 'add', 'Check the build', '--parent', 'jx7297y', '--device', 'studio', ...args],
      { cwd: home, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, body, err, cwd: home };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

// tr-34677 kept the folder of the machine it was armed on, so its precheck
// could never run on the machine it was for.
test('trigger add --device refuses a precheck whose folder the other machine lacks', async () => {
  const r = await triggerAdd(['/Users/me/src/app'], ['--every', '2m', '--precheck', 'true']);
  expect(r.code).toBe(1);
  expect(r.err).toContain(`studio has no folder matching ${r.cwd}`);
  expect(r.err).toContain('--project-path');
  expect(r.body).toBeUndefined();
});

test('trigger add --device takes the folder --project-path names', async () => {
  const r = await triggerAdd(['/Users/me/src/app'], ['--every', '2m', '--precheck', 'true', '--project-path', '/Users/me/src/app']);
  expect(r.code).toBe(0);
  expect(r.body).toMatchObject({ project_path: '/Users/me/src/app', created_device_id: MAC });
});

// --parent only says who the runs report to: with no session to run in, each
// run starts a fresh agent in the folder, --spawn typed or not.
test('trigger add --device refuses a missing folder when the runs are fresh without --spawn', async () => {
  const r = await triggerAdd(['/Users/me/src/app'], ['--every', '2m']);
  expect(r.code).toBe(1);
  expect(r.err).toContain(`studio has no folder matching ${r.cwd}`);
  expect(r.body).toBeUndefined();
});

test('trigger add --device keeps a session trigger, whose runs need no folder', async () => {
  const r = await triggerAdd(['/Users/me/src/app'], ['--every', '2m', '--for', 'jx7297y']);
  expect(r.code).toBe(0);
  expect(r.body).toMatchObject({ created_device_id: MAC, originating_session_ref: 'jx7297y' });
});
