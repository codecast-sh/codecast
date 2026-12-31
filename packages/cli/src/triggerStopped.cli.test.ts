import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

setDefaultTimeout(320_000);

const root = join(import.meta.dir, '../../..');
const row = {
  _id: 'k'.repeat(32), short_id: 'tr-7', title: 'Check the release', prompt: 'Check it', status: 'completed', schedule_type: 'once',
  canceled_on_kill_at: Date.now() - 86_400_000, run_at: Date.now() - 3_600_000, run_count: 0, originating_conversation_id: 'j'.repeat(32),
};

/** Runs `cast trigger …` against a stub backend holding one trigger its session's close stopped. */
async function trigger(...args: string[]) {
  return await run(args, () => true, 0);
}

async function run(args: string[], resumes: (n: number) => boolean, exit: number) {
  let calls = 0;
  const requests: Array<{ path: string; body: any }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      requests.push({ path, body: await req.json().catch(() => null) });
      return Response.json(path === '/cli/tasks/list' ? [row] : { success: path === '/cli/tasks/resume' ? resumes(calls++) : true, _id: row._id });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-stopped-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', ...args],
      { env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdout: 'pipe', stderr: 'pipe', timeout: 100_000, killSignal: 'SIGKILL' },
    );
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(exit);
    return { out: out.replace(/\x1b\[[0-9;]*m/g, ''), requests };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test('ls, show and log say a close stopped the trigger, never that it completed', async () => {
  for (const args of [['ls', '--all'], ['show', row._id], ['log', row._id]]) {
    const { out } = await trigger(...args);
    expect(out.toLowerCase()).toContain('stopped when its session closed');
    expect(out).toContain('never ran');
    expect(out).not.toContain('completed');
    expect(out).not.toContain('No run history yet');
  }
});

test('ls --stopped asks for the span and lists what it gets', async () => {
  const { out, requests } = await trigger('ls', '--stopped', '--since', '30d', '--never-ran');
  const asked = requests.find((r) => r.path === '/cli/tasks/list')!.body.stopped;
  expect(asked.never_ran).toBe(true);
  expect(Math.round((Date.now() - asked.since) / 86_400_000)).toBe(30);
  expect(out).toContain('tr-7');
});

test('resume takes several triggers at once', async () => {
  const { requests } = await trigger('resume', row._id, row._id);
  expect(requests.filter((r) => r.path === '/cli/tasks/resume')).toHaveLength(2);
});

test('one trigger that cannot be resumed does not keep the rest from it, and the command still fails', async () => {
  const { out, requests } = await run(['resume', row._id, row._id], (n) => n > 0, 1);
  expect(requests.filter((r) => r.path === '/cli/tasks/resume')).toHaveLength(2);
  expect(out).toContain('Resumed');
});
