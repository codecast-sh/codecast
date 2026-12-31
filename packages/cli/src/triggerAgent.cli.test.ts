import { expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Each test runs a few real processes, each killed after 30 s: the test must outlast them on a loaded machine.
setDefaultTimeout(150_000);

const root = join(import.meta.dir, '../../..');
const TASK_ID = 'k57abcdefghijklmnopqrstuvwx';
const ROW = {
  _id: TASK_ID, short_id: 'tr-7', title: 'Nightly review', prompt: 'review', status: 'scheduled', schedule_type: 'recurring', interval_ms: 3_600_000,
  run_at: Date.now() + 60_000, mode: 'apply', agent_type: 'claude', cc_account: 'work', model: 'opus', project_path: '/tmp/x',
};

// What each flag check refuses is tested without a process (triggerAgentCli.test.ts). Here a process only shows the
// wiring: the flags reach the check, a refusal prints and exits 1 before the backend is asked, and a request carries them.
// Runs `cast trigger ...` against a stub backend that records what the create and update routes were sent.
async function cast(args: string[]) {
  const sent: Array<{ path: string; body: any }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/cli/tasks/create') {
        sent.push({ path: url.pathname, body: await req.json() });
        return Response.json({ task_id: TASK_ID, short_id: 'tr-7' });
      }
      if (url.pathname === '/cli/tasks/update') {
        sent.push({ path: url.pathname, body: await req.json() });
        return Response.json({ success: true, changed: ['cc_account'] });
      }
      if (url.pathname === '/cli/tasks/list') return Response.json([ROW, { ...ROW, _id: 'x2', short_id: 'tr-8', agent_type: 'opencode', cc_account: undefined, opencode_profile: 'go', model: undefined }]);
      if (url.pathname === '/cli/tasks/resolve') return Response.json({ task: ROW });
      return Response.json({ error: `unexpected ${url.pathname}` }, { status: 404 });
    },
  });
  const home = mkdtempSync(join(tmpdir(), 'trigger-agent-cli-'));
  mkdirSync(join(home, '.codecast'));
  writeFileSync(join(home, '.codecast', 'config.json'), JSON.stringify({ auth_token: 'test-token', convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/cli/src/main.ts'), 'trigger', ...args],
      { env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: 'test', CODECAST_NO_AUTOSTART: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 30_000, killSignal: 'SIGKILL' },
    );
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out: out.replace(/\x1b\[[0-9;]*m/g, ''), err, sent };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

const add = (...args: string[]) => cast(['add', 'review the PRs', '--parent', 'jx7c4n2', '--in', '1h', ...args]);

test('trigger add sends any local client as typed, and none when --agent is not typed', async () => {
  const opencode = await add('--agent', 'opencode');
  expect(opencode.code).toBe(0);
  expect(opencode.sent[0].body.agent_type).toBe('opencode');
  expect(opencode.out).toContain('tr-7');
  expect(opencode.err).toContain('note: the opencode run is linked to this trigger once its session syncs');

  const plain = await add();
  expect(plain.code).toBe(0);
  expect('agent_type' in plain.sent[0].body && plain.sent[0].body.agent_type !== undefined).toBe(false);
});

test('trigger add --account reaches the backend on a claude trigger', async () => {
  const account = await add('--agent', 'claude', '--account', 'work');
  expect(account.code).toBe(0);
  expect(account.sent[0].body).toMatchObject({ agent_type: 'claude', cc_account: 'work' });
});

test('trigger add refuses what the client cannot do, before it asks the backend anything', async () => {
  for (const [args, message] of [
    [['--agent', 'codex', '--account', 'work'], 'codex runs take no Claude account'],
    [['--agent', 'cursor', '--safe'], 'cannot be fenced read-only'],
  ] as const) {
    const r = await add(...args);
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
    expect(r.sent).toHaveLength(0);
  }
});

test('trigger update sets and clears a pin, and sends nothing for it when it is not typed', async () => {
  const set = await cast(['update', TASK_ID, '--account', 'work']);
  expect(set.code).toBe(0);
  expect(set.sent[0].body.cc_account).toBe('work');
  const cleared = await cast(['update', TASK_ID, '--account', '', '--agent', 'codex']);
  expect(cleared.sent[0].body).toMatchObject({ cc_account: '', agent_type: 'codex' });
  const other = await cast(['update', TASK_ID, '--title', 'Renamed']);
  expect('cc_account' in other.sent[0].body).toBe(false);
});

test('trigger update runs the checks trigger add runs, before it asks the backend anything', async () => {
  const claudeCode = await cast(['update', TASK_ID, '--agent', 'Claude-Code']);
  expect(claudeCode.code).toBe(0);
  expect(claudeCode.sent[0].body.agent_type).toBe('claude');
  const unknown = await cast(['update', TASK_ID, '--agent', 'nope']);
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain('Unknown agent "nope"');
  expect(unknown.sent).toEqual([]);
});

test('trigger update and add warn when this machine lacks the account or profile, and still save', async () => {
  const account = await cast(['update', TASK_ID, '--account', 'ghost-account']);
  expect(account.code).toBe(0);
  expect(account.err).toContain('warning: no saved account named "ghost-account"');
  expect(account.sent[0].body.cc_account).toBe('ghost-account');
  const added = await add('--profile', 'ghost-profile');
  expect(added.code).toBe(0);
  expect(added.err).toContain('warning: Claude provider profile "ghost-profile" is not on this machine');
  expect(added.sent[0].body.profile).toBe('ghost-profile'); // which kind it is follows the agent: the backend decides
  expect('claude_profile' in added.sent[0].body).toBe(false);
  const cleared = await cast(['update', TASK_ID, '--profile', '']);
  expect(cleared.err).not.toContain('warning');
});

test('trigger update sends --profile as the profile of the agent the trigger runs, and refuses what that agent cannot take before asking the backend', async () => {
  const set = await cast(['update', TASK_ID, '--agent', 'opencode', '--profile', 'go']);
  expect(set.code).toBe(0);
  expect(set.sent[0].body).toMatchObject({ agent_type: 'opencode', profile: 'go' });
  const cleared = await cast(['update', TASK_ID, '--profile', '']);
  expect(cleared.sent[0].body.profile).toBe('');
  const codex = await cast(['update', TASK_ID, '--agent', 'codex', '--profile', 'work']);
  expect(codex.code).toBe(0);
  expect(codex.sent[0].body).toMatchObject({ agent_type: 'codex', profile: 'work' });
  const gemini = await cast(['update', TASK_ID, '--agent', 'gemini', '--profile', 'work']);
  expect(gemini.code).toBe(1);
  expect(gemini.sent).toEqual([]);
});

test('trigger ls and show say the agent and its pin', async () => {
  const ls = await cast(['ls', '--all']);
  expect(ls.out).toContain('claude/opus (account work)');
  expect(ls.out).toContain('opencode/default (profile go)');
  const show = await cast(['show', TASK_ID]);
  expect(show.out).toContain('claude/opus (account work)');
});
