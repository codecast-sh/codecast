import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

// Each test starts whole CLI processes, which take seconds apiece on a busy
// host. Their own 20 s limit is the one that should end a hung one.
setDefaultTimeout(60_000);

const root = join(import.meta.dir, '../../..');
const TEAM_ID = 'k57teamcodecastaaaaaaaaaaaaaaaaa';

// `cast line deploy targets --team Codecast`: the server's own refusal tells the
// caller to "pass --team <name|id>", and the name used to reach the route as a
// malformed id ("Value does not match validator. Path: .team_id", jx7338a:1211).
async function deployTargets(team: string) {
  const bodies: any[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/cli/teams') return Response.json({ teams: [{ _id: TEAM_ID, name: 'Codecast' }, { _id: 'k57teamunionaaaaaaaaaaaaaaaaaaaa', name: 'Union' }], active_team_id: null });
      if (url.pathname === '/cli/deploys/targets') {
        bodies.push(structuredClone(await req.json()));
        return Response.json({ repository: 'acme/widgets', targets: [] });
      }
      return Response.json({ error: `unexpected ${url.pathname}` }, { status: 404 });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'line-deploy-team-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  const repo = join(home, 'widgets');
  mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: repo });
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'line', 'deploy', 'targets', '--team', team, '--json'],
      { cwd: repo, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1', CODECAST_CWD: repo }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err, bodies };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test('line deploy targets --team <name> sends the team id', async () => {
  const r = await deployTargets('Codecast');
  expect(r.err).not.toContain('unexpected');
  expect(r.code).toBe(0);
  expect(r.bodies).toHaveLength(1);
  expect(r.bodies[0]).toMatchObject({ repository: 'acme/widgets', team_id: TEAM_ID });
});

test('line deploy targets --team with a name no team has stops before the route, naming the teams', async () => {
  const r = await deployTargets('Nope');
  expect(r.code).not.toBe(0);
  expect(r.err).toContain('No team matching "Nope"');
  expect(r.err).toContain('Codecast');
  expect(r.bodies).toHaveLength(0);
});
