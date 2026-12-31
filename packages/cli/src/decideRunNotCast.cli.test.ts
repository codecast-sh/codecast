import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Each test starts whole CLI processes, which take seconds apiece on a busy
// host. Their own 20 s limit is the one that should end a hung one.
setDefaultTimeout(60_000);

const root = join(import.meta.dir, '../../..');

// `cast decide --run "gh pr merge 5202 --squash"` used to post the card, and the
// person's Yes then ran `cast gh …`, which failed (jx72n07:1269, jx7c455).
// It is refused before anything reaches the server.
async function decideRun(run: string) {
  const paths: string[] = [];
  const server = Bun.serve({ port: 0, fetch: (req) => { paths.push(new URL(req.url).pathname); return Response.json({ error: 'stop' }, { status: 500 }); } });
  const home = mkdtempSync(join(tmpdir(), 'decide-run-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'decide', 'Merge the change?', '--run', run, '--session', 'jx7testsession'],
      { cwd: home, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1', CODECAST_CWD: home }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err, paths };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test('decide --run with a command outside cast is refused before the card is posted', async () => {
  const r = await decideRun('gh pr merge 5202 --squash');
  expect(r.code).not.toBe(0);
  expect(r.err).toContain('"gh" is not one');
  expect(r.paths.filter((p) => p.includes('decide'))).toHaveLength(0);
});

test('decide --run with a cast verb gets past the check', async () => {
  const r = await decideRun('cast role ls');
  expect(r.err).not.toContain('is not one');
});
