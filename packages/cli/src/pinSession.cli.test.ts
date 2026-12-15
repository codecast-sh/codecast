import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = join(import.meta.dir, '../../..');

// ct-111514: pinning a session in the person's inbox existed only as the app's
// pinSession action, so an agent asked to pin a session had to hand the job
// back ("the CLI has no pin command"). `cast pin <session>` / `cast unpin`
// must reach the server the way `cast stash` / `cast restore` do, and must not
// be the public-profile pin that `cast share --public` uses
// (/cli/sessions/pin|unpin, which pins a conversation on a public profile).
const PUBLIC_PROFILE_ROUTES = new Set(['/cli/sessions/pin', '/cli/sessions/unpin']);

async function runCast(args: string[]) {
  const calls: Array<{ path: string; body: string }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      calls.push({ path: new URL(req.url).pathname, body: await req.text() });
      return Response.json({ ok: true, short_id: 'jx7pintest', session_id: 'jx7pintest', pinned: args[0] === 'pin', was_pinned: args[0] !== 'pin' });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'pin-session-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), ...args],
      { cwd: home, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1', CODECAST_CWD: home }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 30_000, killSignal: 'SIGKILL' },
    );
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err, calls };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

for (const verb of ['pin', 'unpin'] as const) {
  test(`cast ${verb} <session> changes the session's inbox pin on the server`, async () => {
    const r = await runCast([verb, 'jx7pintest']);
    expect(r.err).not.toContain(`unknown command '${verb}'`);
    expect(r.code).toBe(0);
    const sent = r.calls.filter((c) => c.body.includes('jx7pintest') && !PUBLIC_PROFILE_ROUTES.has(c.path));
    expect(sent.length).toBeGreaterThan(0);
  }, 40_000);
}
