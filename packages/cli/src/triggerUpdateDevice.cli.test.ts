import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Each test starts whole CLI processes, which take seconds apiece on a busy
// host. Their own 20 s limit is the one that should end a hung one.
setDefaultTimeout(60_000);

const root = join(import.meta.dir, '../../..');

const DEVICES = [
  { device_id: 'a1b2c3d4-0000-4000-8000-000000000001', label: 'macOS - laptop', hostname: 'laptop', online: true, local_project_roots: ['/Users/me/src/app'] },
  { device_id: 'e5f6a7b8-0000-4000-8000-000000000002', label: 'Linux - build-server', hostname: 'build-server', online: true, local_project_roots: ['/home/ubuntu/src/app'] },
];
// Longer than a short id, so the CLI takes it as the trigger's own id with no lookup.
const TASK_ID = 'k57abcdefghijklmnopqrstuvwx';

// Runs `cast trigger update` against a stub backend: the device list answers
// the Convex query, and the update route records what it was sent.
async function triggerUpdate(args: string[], stdin?: string, row: Record<string, unknown> = {}) {
  const updates: any[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/query') return Response.json({ status: 'success', value: DEVICES, logLines: [] });
      if (url.pathname === '/cli/tasks/list') return Response.json([{ _id: TASK_ID, ...row }]);
      if (url.pathname === '/cli/tasks/update') {
        updates.push(await req.json());
        return Response.json({ success: true, changed: ['created_device_id'] });
      }
      return Response.json({ error: `unexpected ${url.pathname}` }, { status: 404 });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-update-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(
    join(home, '.codecast', 'config.json'),
    JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }),
  );
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', 'update', TASK_ID, ...args],
      { env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out: out.replace(/\x1b\[[0-9;]*m/g, ''), err, updates };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test('trigger update --device sends the id of the machine the name resolves to', async () => {
  const byName = await triggerUpdate(['--device', 'build-server']);
  expect(byName.err).toBe('');
  expect(byName.code).toBe(0);
  expect(byName.updates).toHaveLength(1);
  expect(byName.updates[0]).toMatchObject({ task_id: TASK_ID, created_device_id: 'e5f6a7b8-0000-4000-8000-000000000002' });
  expect(byName.out).toContain('created_device_id');

  const byPrefix = await triggerUpdate(['--device', 'a1b2c3d4']);
  expect(byPrefix.code).toBe(0);
  expect(byPrefix.updates[0].created_device_id).toBe('a1b2c3d4-0000-4000-8000-000000000001');
});

test('trigger update --device with a name no machine has changes nothing', async () => {
  const r = await triggerUpdate(['--device', 'no-such-machine']);
  expect(r.code).toBe(1);
  expect(r.err).toContain('no device matches --device "no-such-machine"');
  expect(r.updates).toHaveLength(0);
});

test('trigger update --device moves the folder to the one that machine has', async () => {
  const moved = await triggerUpdate(['--device', 'laptop'], undefined, { project_path: '/home/ubuntu/src/app', precheck: 'true', created_device_id: DEVICES[1].device_id });
  expect(moved.err).toBe('');
  expect(moved.updates[0].project_path).toBe('/Users/me/src/app');

  const named = await triggerUpdate(['--device', 'laptop', '--project-path', '/Users/me/other'], undefined, { project_path: '/home/ubuntu/src/app', precheck: 'true' });
  expect(named.updates[0].project_path).toBe('/Users/me/other');
});

test('trigger update --device refuses a gated trigger whose folder that machine lacks', async () => {
  const r = await triggerUpdate(['--device', 'laptop'], undefined, { project_path: '/home/ubuntu/src/gone', precheck: 'true' });
  expect(r.code).toBe(1);
  expect(r.err).toContain('macOS - laptop has no folder matching /home/ubuntu/src/gone');
  expect(r.updates).toHaveLength(0);
});

test('trigger update --device lets a project trigger move, unless its runs are fresh', async () => {
  const row = { project_path: '/home/ubuntu/src/gone', project_id: 'p1', created_device_id: DEVICES[1].device_id };
  const turns = await triggerUpdate(['--device', 'laptop'], undefined, row);
  expect(turns.code).toBe(0);
  expect(turns.updates[0].created_device_id).toBe(DEVICES[0].device_id);
  const fresh = await triggerUpdate(['--device', 'laptop'], undefined, { ...row, project_spawn: true });
  expect(fresh.code).toBe(1);
  expect(fresh.updates).toHaveLength(0);
});

test('an edit without --device sends no device', async () => {
  const r = await triggerUpdate(['--title', 'Renamed']);
  expect(r.code).toBe(0);
  expect(r.updates[0].title).toBe('Renamed');
  expect('created_device_id' in r.updates[0]).toBe(false);
});

// `cast trigger add` takes its prompt as a positional, so agents write the same
// shape for an edit. Commander drops a stray positional silently, and the edit
// reported success with the old prompt still in place (jx79c4v:2701).
test('trigger update takes a positional prompt, from stdin with -', async () => {
  const r = await triggerUpdate(['--title', 'Renamed', '-'], 'New brief\n');
  expect(r.err).toBe('');
  expect(r.code).toBe(0);
  expect(r.updates[0]).toMatchObject({ title: 'Renamed', prompt: 'New brief' });
});

test('trigger update refuses a positional prompt alongside --prompt', async () => {
  const r = await triggerUpdate(['first', '--prompt', 'second']);
  expect(r.code).toBe(1);
  expect(r.err).toContain('--prompt');
  expect(r.updates).toHaveLength(0);
});

test('trigger update refuses an unquoted prompt instead of saving its first word', async () => {
  const r = await triggerUpdate(['Check', 'CI', 'again']);
  expect(r.code).toBe(1);
  expect(r.err).toContain('too many arguments');
  expect(r.updates).toHaveLength(0);
});

test('trigger update can enable, remove or preserve a watch', async () => {
  expect((await triggerUpdate(['--watch'])).updates[0].watch).toBe(true);
  expect((await triggerUpdate(['--no-watch'])).updates[0].watch).toBe(false);
  expect((await triggerUpdate(['--title', 'Renamed'])).updates[0].watch).toBeUndefined();
});
