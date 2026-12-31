import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Each test starts whole CLI processes, which take seconds apiece on a busy
// host. Their own 20 s limit is the one that should end a hung one.
setDefaultTimeout(60_000);

const root = join(import.meta.dir, '../../..');
const id = 'k'.repeat(32);

// Runs `cast trigger log` against a stub backend holding one trigger row.
async function triggerLog(row: Record<string, unknown>) {
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json([{ _id: id, short_id: 'tr-7', precheck: 'check-queue', ...row }]),
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-log-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(
    join(home, '.codecast', 'config.json'),
    JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }),
  );
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', 'log', id],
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

test('trigger log says a precheck failed, not that it skipped, when it never answered', async () => {
  const out = await triggerLog({
    last_precheck_skip_at: Date.now() - 60_000,
    last_precheck_skip_reason: 'precheck timed out after 60s',
    last_precheck_skip_errored: true,
  });
  expect(out).toContain('failed 1m ago: precheck timed out after 60s');
  expect(out).not.toContain('skipped');
  expect(out).toContain('No agent has run yet');
});

test('trigger log still says skipped when the precheck answered no', async () => {
  const out = await triggerLog({ last_precheck_skip_at: Date.now() - 60_000, last_precheck_skip_reason: 'precheck exited 1' });
  expect(out).toContain('skipped 1m ago: precheck exited 1');
});
