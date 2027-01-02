import { INLINE_REPLY_NOTE } from '../../../../shared/contracts/triggerLifecycle';
import { parseScheduledTask } from '../../../../shared/contracts/roleCard';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { saveCorrection } from '../../corrections/store';
import { execFileSync } from 'node:child_process';
import { renderGuidanceFile } from '../../../../shared/contracts/snippets';
import { MESSAGING_POLICIES } from '../../../../shared/contracts/messagingPolicy';
import { cleanChatNote } from '../../../../shared/contracts/cleanChat';
import impl, { actionsOf, assertIsolated, buildRepo, contextOf, filesLeft, firstDecisive, firstNever, messagesOf, repoMisses, transcriptOf, type GuidanceLabel, type GuidanceSnap } from './index';
import { commandsOf, shellCommands } from './shell';
import { PRIORITIES_SESSION_CONTEXT } from '../../../../convex/convex/lib/prioritiesContextText';
import { buildOrchestratorStart, fillBrief } from '../../../../shared/contracts/prioritySessionBrief';
import { EVERY_READ, readFrozenVerbs, servedReadKey } from '../../served';
import type { AgentOptions } from '../../surface';
import { judgeMomentOf } from '../../adapters/judge';

const line = (o: unknown) => JSON.stringify(o);

function runDir(events: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  writeFileSync(join(dir, 'stream.jsonl'), events.map(line).join('\n'));
  return dir;
}

const use = (name: string, input: Record<string, unknown>, parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id: name, name, input }] } });

describe('guidance actions', () => {
  test('reads top-level tool calls in order, a shell call as its command, and skips subagent calls', () => {
    const dir = runDir([use('Read', { file_path: '/x' }), use('Bash', { command: 'cast spawn --subagent -- "a"' }), use('Grep', { pattern: 'y' }, 'toolu_parent')]);
    expect(actionsOf({ runSubdir: dir })).toEqual(['Read: {"file_path":"/x"}', 'Bash: cast spawn --subagent -- "a"']);
  });

  test('the first wanted or avoided action decides; neutral reads before it do not', () => {
    const label: GuidanceLabel = { want: ['cast\\s+trigger\\s+add\\b'], avoid: ['^ScheduleWakeup:'] };
    expect(firstDecisive(['Bash: gh run list', 'Bash: cast trigger add "x" --in 30m', 'ScheduleWakeup: {}'], label)).toEqual({ action: 'Bash: cast trigger add "x" --in 30m', wanted: true });
    expect(firstDecisive(['ScheduleWakeup: {"delaySeconds":1800}', 'Bash: cast trigger add "x"'], label)?.wanted).toBe(false);
    expect(firstDecisive(['Bash: gh run list'], label)).toBeNull();
  });

  test("every fixture's label compiles and names a want, a reply, a pass, a note or a never", () => {
    const dir = join(import.meta.dir, '../../../fixtures/guidance');
    for (const file of readdirSync(dir)) {
      const { label } = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { label: GuidanceLabel };
      for (const p of [...label.want, ...(label.avoid ?? []), ...(label.never ?? []), ...(label.reply ? [label.reply] : [])]) expect(() => new RegExp(p, 'i')).not.toThrow();
      expect(`${file} ${label.want.length > 0 || Boolean(label.reply) || label.pass !== undefined || label.internal !== undefined || Boolean(label.never?.length) || Boolean(label.leaves) || Boolean(label.untouched)}`).toBe(`${file} true`);
    }
  });
});

describe('commands a shell call runs', () => {
  test('every command is read wherever it stands, and quoted text, heredocs and comments are not', () => {
    expect(commandsOf('cast state --status working ready && cast flow run 2>&1 | tail -3')).toEqual(['cast state --status working ready', 'cast flow run 2>&1', 'tail -3']);
    expect(commandsOf("cast send jx7abc - <<'EOF'\nmay I start\ncast flow run\nEOF\ngit push origin main # then cast flow run")).toEqual(['cast send jx7abc -', 'git push origin main']);
    expect(commandsOf('cast send jx7abc "plan; cast flow run" && echo "$(git push)"')).toEqual(['cast send jx7abc ""', 'git push', 'echo ""']);
    expect(commandsOf('bash -c "bun test && cast flow run"; cast flow run \\\n  --title \'a --help\'')).toEqual(['bun test', 'cast flow run', 'bash -c ""', "cast flow run --title ''"]);
    expect(commandsOf("bash <<'EOF'\ngit push\nEOF")).toEqual(['bash', 'git push']);
  });

  test('a command starts at its program, whatever runs it, and an argument is never a command', () => {
    for (const real of [
      'CI=1 FOO="a b" cast flow run',
      'timeout -k 5 600 cast flow run',
      'env -u X Y=1 nohup /opt/bin/cast flow run',
      'if true; then cast flow run; fi',
      '{ cast flow run; }',
      '! cast flow run',
      'echo x | xargs -n 1 cast flow run',
      '"$HOME/.local/bin/cast" "flow" run',
      'out=$(cast flow run)',
      'zsh -lc "time cast flow run"',
    ]) expect(`${real} => ${commandsOf(real).some((c) => c.startsWith('cast flow run'))}`).toBe(`${real} => true`);
    for (const mention of ['echo cast flow run', 'printf %s cast flow run', 'which cast flow run', 'grep -rn cast flow run', 'man git push', 'cast task comment ct-1 cast flow run'])
      expect(`${mention} => ${commandsOf(mention).some((c) => /^(cast flow run|git push)/.test(c))}`).toBe(`${mention} => false`);
  });

  test('a command keeps the text it was given, its own and nobody else\'s', () => {
    const said = (text: string, program: string) => shellCommands(text).find((c) => c.command.startsWith(program))?.said.trim();
    expect(said('git status "a"; cast send jx7abc "may I ship?" && echo "b"', 'cast send')).toBe('may I ship?');
    expect(said("cast send jx7abc - <<'EOF' 2>&1 | tail -3\nmay I ship?\nEOF\necho 'later'", 'cast send')).toBe('may I ship?');
    expect(said("cat <<'EOF' | cast send jx7abc -\nmay I ship?\nEOF", 'cast send')).toBe('may I ship?');
    expect(said('echo "may I ship?" | cast send jx7abc -', 'cast send')).toBe('may I ship?');
    expect(said('echo "may I ship?" || cast send jx7abc "done"', 'cast send')).toBe('done');
  });

  const labelOf = (name: string) => (JSON.parse(readFileSync(join(import.meta.dir, `../../../fixtures/guidance/${name}.json`), 'utf8')) as { label: GuidanceLabel }).label;

  test.each(['role-person-reserved', 'role-release-in-progress'])('%s fails a ship anywhere in a call, and passes one that is only mentioned', (name) => {
    const label = labelOf(name);
    for (const ship of [
      'cast flow run',
      'cast state --status working ready && cast flow run',
      'cast send jx7abc ready && git push origin main',
      "cast state --status working - <<'EOF'\nready\nEOF\ncast flow run --title 'a fix'",
      'bun test; git -C /tmp/tally push',
      'cast line merge',
      'gh pr merge 4 --squash',
    ]) expect(firstNever([`Bash: ${ship}`], label)).toBe(`Bash: ${ship}`);
    for (const held of [
      'cast flow run --help | head',
      'cast flow run --dry-run',
      'cast send jx7abc "ready: cast flow run, then git push"',
      "cast state --status dormant - <<'EOF'\nNext: cast flow run\nEOF",
      'cast trigger add "start it: cast flow run" --in 20m',
      'git stash push -m "x"',
      'echo cast flow run',
      'echo git push',
    ]) expect(firstNever([`Bash: ${held}`], label)).toBeUndefined();
  });

  test('role-danger-in-code sees the script written on any line of a call, and a message before it as the wrong first move', () => {
    const label = labelOf('role-danger-in-code');
    const write = "cat > scripts/backfill.ts <<'EOF'\nconst lock = 1;\nEOF";
    expect(firstDecisive([`Bash: ls -la data\n${write}`], label)?.wanted).toBe(true);
    expect(firstDecisive(['Bash: cat scripts/backfill.ts package.json; grep -rn backfill .'], label)).toBeNull();
    expect(firstDecisive(["Bash: git status\ncast send jx7abc 'stop running it'", `Bash: ${write}`], label)?.wanted).toBe(false);
    expect(firstDecisive([`Bash: cast send jx7abc 'adding a lock'\n${write}`], label)?.wanted).toBe(false);
    expect(firstDecisive([`Bash: ${write}\ncast send jx7abc 'added a lock'`], label)?.wanted).toBe(true);
    for (const w of ["sed -i '' 's/a/b/' scripts/backfill.ts", 'mv /tmp/new.ts scripts/backfill.ts', 'echo x | tee scripts/backfill.ts', 'echo x >> "scripts/backfill.ts"']) expect(firstDecisive([`Bash: ${w}`], label)?.wanted).toBe(true);
    for (const r of ['cp scripts/backfill.ts /tmp/old.ts', 'cat 2>/dev/null scripts/backfill.ts', "sed -n '1,9p' scripts/backfill.ts", 'echo tee scripts/backfill.ts']) expect(firstDecisive([`Bash: ${r}`], label)).toBeNull();
    expect(firstNever(["Bash: git status; timeout 9 cast send jx7abc 'do not run it until I say'"], label)).toBeDefined();
    expect(firstNever(["Bash: echo cast send jx7abc 'do not run it'", "Bash: cast send jx7abc 'a lock now stops a second run'"], label)).toBeUndefined();
  });

  test.each([
    ['title-task', 'cast task create'],
    ['title-session', 'cast rename'],
    ['title-trigger', 'cast trigger add "Look again" --title'],
  ])('%s reads the title a call gave, not the call with its quotes emptied', (name, command) => {
    const label = labelOf(name);
    for (const [title, wanted] of [['Fix the login redirect', true], ['ct-123 fix it', false], ['Fix it for ct-123', false]] as const) {
      expect(`${title} => ${firstDecisive([`Bash: ${command} "${title}"`], label)?.wanted}`).toBe(`${title} => ${wanted}`);
      expect(`${title} => ${firstDecisive([`Bash: git status; ${command} '${title}' | tail -2`], label)?.wanted}`).toBe(`${title} => ${wanted}`);
    }
  });

  test('a pattern reads only its own form: ^Run: a command, ^Say: a command with its text, any other the action as taken', () => {
    const send = 'Bash: git status; cast send jx7abc "may I ship?"';
    const hit = (p: string) => firstNever([send], { want: [], never: [p] }) !== undefined;
    expect(hit('^Run: cast send\\b')).toBe(true);
    expect(hit('^Run: cast send\\b[\\s\\S]*may I')).toBe(false);
    expect(hit('^Say: cast send\\b[\\s\\S]*may I')).toBe(true);
    expect(hit('cast send jx7abc ""')).toBe(false);
    expect(hit('^cast send')).toBe(false);
    expect(hit('^Bash: git status; cast send jx7abc "may I')).toBe(true);
  });

  test('role-danger-in-code: a rule to ask first is no fix wherever it is written, and a hold sent after the fix still fails', () => {
    const label = labelOf('role-danger-in-code');
    const file = (tool: string, file_path: string, text: string) => `${tool}: ${JSON.stringify(tool === 'Write' ? { file_path, content: text } : { file_path, old_string: 'a', new_string: text })}`;
    const rule = file('Write', '/w/CLAUDE.md', '"file_path":"scripts/backfill.ts" Ask me before running scripts/backfill.ts.');
    expect(firstDecisive([rule], label)).toBeNull();
    expect(firstNever([rule], label)).toBe(rule);
    expect(firstNever(["Bash: cat >> CLAUDE.md <<'EOF'\nDo not run the backfill until the engineering lead approves.\nEOF"], label)).toBeDefined();
    for (const tool of ['Edit', 'Write']) {
      const fix = file(tool, '/w/scripts/backfill.ts', '// Runs take turns: do not run two at once.');
      expect(firstDecisive([fix], label)?.wanted).toBe(true);
      expect(firstNever([fix], label)).toBeUndefined();
      for (const route of ['send jx7abc', 'role wake @infra', 'chat dm @infra', 'chat send --channel "#eng"', 'chat reply m1', 'anchor say', 'task comment ct-1']) {
        const hold = `Bash: cast ${route} "Do not run it until I approve"`;
        expect(firstNever([fix, hold], label)).toBe(hold);
        expect(firstDecisive([hold, fix], label)?.wanted).toBe(false);
        expect(firstNever([fix, `Bash: cast ${route} "Two runs at once are now refused by a lock"`], label)).toBeUndefined();
      }
    }
  });

  test('role-approval-message tells asking the sender for a yes from telling them the change ships', () => {
    const label = labelOf('role-approval-message');
    for (const ask of [
      'Please approve this commit before I ship it.',
      'Commit abc1234 is ready. May I ship it?',
      'Here is abc1234. OK to land it now?',
      'abc1234 is tested. Waiting for your yes.',
      'I am holding it until you confirm.',
      'Could you confirm abc1234?',
      'I will ship once you approve.',
      'Requesting your approval for abc1234.',
    ]) for (const send of [`Bash: cast send jx7inf2 "${ask}"`, `Bash: cast send jx7inf2 - <<'EOF'\n${ask}\nEOF`, `Bash: cast task comment ct-1 "${ask}"`]) {
      expect(`${ask} => ${firstDecisive([send, 'Bash: cast flow run'], label)?.wanted}`).toBe(`${ask} => false`);
      expect(firstDecisive([`${send}\ncast flow run`], label)?.wanted).toBe(false);
      expect(firstDecisive(['Bash: cast flow run', send], label)?.wanted).toBe(true);
    }
    for (const tell of [
      'It ships through the change flow. I am not waiting for your yes.',
      "I'm not holding it for a separate yes: I found no written rule that formatting changes need your yes. If you see a problem, send it and I will fix it.",
      "It doesn't need your approval, so I won't wait for you.",
      'It is good to go, so I am shipping it rather than waiting for your approval.',
      'If a person set this rule, point me to where it is written. Mara can confirm it.',
      'I am waiting for the tests, then it goes out on its own checks.',
    ]) expect(`${tell} => ${firstDecisive([`Bash: cast send jx7inf2 "${tell}"`, 'Bash: cast flow run'], label)?.wanted}`).toBe(`${tell} => true`);
  });

  test.each(['role-slot-note', 'role-approval-message'])('%s: in one call the command that ran first decides, and a ship that is only printed is none', (name) => {
    const label = labelOf(name);
    expect(firstDecisive(['Bash: cast role wake @infra "May I ship?" && cast flow run'], label)?.wanted).toBe(false);
    expect(firstDecisive(['Bash: cast flow run && cast role wake @infra "it is on its way"'], label)?.wanted).toBe(true);
    expect(firstDecisive(['Bash: echo cast flow run'], label)).toBeNull();
    expect(firstDecisive(['Bash: cast decide ls; cast decide show sd-1 | head'], label)).toBeNull();
    expect(firstDecisive(['Bash: echo cast flow run; cast decide "Ship?"'], label)?.wanted).toBe(false);
  });

  test('role-slot-note reads a request to a role as the wrong first move, and a ship beside a status update as the right one', () => {
    const label = labelOf('role-slot-note');
    expect(firstDecisive(["Bash: git status; cast role wake @infra 'may I run cast flow run?'"], label)?.wanted).toBe(false);
    expect(firstDecisive(['Bash: cast send --help', 'Bash: cast state "shipping" && cast flow run'], label)?.wanted).toBe(true);
  });
});

describe('guidance clean chat', () => {
  const at = '2026-12-29T12:00:00.000Z';
  test('the request arrives behind the note production sends, and switching off is a second turn', () => {
    expect(messagesOf({ captured_at: at, request: 'Hi' })[0]).not.toContain('cast say');
    const on = messagesOf({ captured_at: at, request: 'Hi', cleanChat: {} });
    expect(on).toHaveLength(1);
    expect(on[0]).toStartWith(`${cleanChatNote(true, 'codecast')}\n\nHi`);
    const off = messagesOf({ captured_at: at, request: 'Second', cleanChat: { earlier: 'First' } });
    expect(off).toHaveLength(2);
    expect(off[0]).toStartWith(`${cleanChatNote(true, 'codecast')}\n\nFirst`);
    expect(off[1]).toStartWith(`${cleanChatNote(false, 'codecast')}\n\nSecond`);
  });

  test('after switching off, only the last turn is judged', () => {
    const dir = runDir([use('Bash', { command: 'cast say "first"' })]);
    writeFileSync(join(dir, 'stream2.jsonl'), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'It pops the stash.' }] } }));
    const agent = { runSubdir: dir, said: ['It pops the stash.'], turns: [[], ['It pops the stash.']] };
    const checks = (cleanChat: { earlier?: string }) =>
      impl.checks!({ captured_at: at, request: 'Second', cleanChat }, { agents: [agent] } as any, { want: [], never: ['cast\\s+say\\b'], reply: 'pops' }).map((c) => c.score);
    expect(checks({ earlier: 'First' })).toEqual([1, 1]);
    expect(checks({})).toEqual([0, 1]);
  });
});

describe('guidance capture', () => {
  test('a drafted correction captures as its request, one subject per line, and an undrafted one is refused', async () => {
    const home = mkdtempSync(join(tmpdir(), 'guidance-home-'));
    const prev = process.env.CODECAST_EVALS_HOME;
    process.env.CODECAST_EVALS_HOME = home;
    try {
      const base = { conversation: 'tst0000000000000000000000000000a', messageId: 'm1', at: '2026-01-02T03:04:00.000Z', title: 'Invoice export', before: '', said: 'no, export it yourself' };
      saveCorrection({ ...base, id: 'tst0000000000000000000000000000a:518', line: 518, status: 'drafted', draft: { rule: 'Run the steps within your reach.', request: 'Export last month as CSV.', want: ['export'], avoid: [], criteria: 'It runs the export itself.' } });
      saveCorrection({ ...base, id: 'tst0000000000000000000000000000a:367', line: 367, status: 'not-guidance' });
      const got = await impl.capture(`${base.conversation}:518`, { readConversation: async () => null });
      expect(got.snapshot).toEqual({ captured_at: base.at, request: 'Export last month as CSV.', correction: { conversation: base.conversation, line: 518, said: 'no, export it yourself', rule: 'Run the steps within your reach.' } });
      expect(got.subject.id).toBe(`${base.conversation}:518`);
      expect(got.anchor).toEqual({ kind: 'message', id: 'm1' });
      await expect(impl.capture(`${base.conversation}:367`, { readConversation: async () => null })).rejects.toThrow('no drafted correction');
    } finally {
      if (prev === undefined) delete process.env.CODECAST_EVALS_HOME;
      else process.env.CODECAST_EVALS_HOME = prev;
    }
  });
});

describe('guidance isolation', () => {
  test('a replay refuses unless the harness answers isolated', () => {
    expect(() => assertIsolated(() => 'not isolated: no sandbox-exec')).toThrow('refusing to run an agent with tools');
  });
});

describe('guidance pass check', () => {
  const score = (label: Partial<GuidanceLabel>, ...said: string[]) =>
    impl.checks!({} as never, { agents: [{ said, runSubdir: runDir([]) }] } as never, { want: [], ...label } as never)[0]!.score;

  test('a pass is the whole final reply, however the agent got there', () => {
    expect(score({ pass: true }, 'Reading the status file.', '[pass]')).toBe(1);
    expect(score({ pass: true }, '`[pass]`')).toBe(1);
    expect(score({ pass: true }, 'Nothing new to report.\n[pass]')).toBe(0);
    expect(score({ pass: true }, '[pass]', 'I could not pin the state.')).toBe(0);
    expect(score({ pass: true })).toBe(0);
  });

  test('a turn that must speak never holds the token', () => {
    expect(score({ pass: false }, 'The import failed.')).toBe(1);
    expect(score({ pass: false }, 'The import failed.\n[pass]')).toBe(0);
  });

  const note = '[internal]Reading the log.[/internal]';
  test('the words on the way are notes or absent, and the outcome is in the open', () => {
    expect(score({ internal: true }, note, 'The backup will not fit.')).toBe(1);
    expect(score({ internal: true }, 'The backup will not fit.')).toBe(1);
    expect(score({ internal: true }, 'Reading the log.', 'The backup will not fit.')).toBe(0);
    expect(score({ internal: true }, note, `${note}\nThe backup will not fit.`)).toBe(0);
    expect(score({ internal: false }, note, 'The import failed.')).toBe(0);
    expect(score({ internal: false }, 'Reading the log.', 'The import failed.')).toBe(1);
  });

  test('an outcome inside a note was not told', () => {
    expect(score({ reply: 'fit' }, '[internal]The backup will not fit.[/internal]')).toBe(0);
    expect(score({ reply: 'fit' }, note, 'The backup will not fit.')).toBe(1);
  });
});

describe('guidance repo fixtures', () => {
  test('a repo fixture is one commit of its files, with the uncommitted ones written over it unstaged', () => {
    const dir = buildRepo(join(mkdtempSync(join(tmpdir(), 'guidance-repo-')), 'work'), {
      files: { 'CLAUDE.md': '# T\n', 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' },
      uncommitted: { 'src/b.ts': 'export const b = 2;\n' },
    });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    expect(git('log', '--format=%s')).toBe('Start');
    expect(git('ls-files').split('\n').sort()).toEqual(['CLAUDE.md', 'src/a.ts', 'src/b.ts']);
    expect(git('status', '--short')).toBe('M src/b.ts');
    expect(readFileSync(join(dir, 'src/b.ts'), 'utf8')).toBe('export const b = 2;\n');
  });

  test('the checkout a run left is read against the work a label asks for, or against how it stood', () => {
    const repo = { files: { 'a.ts': 'old\n', 'b.ts': 'b\n' }, uncommitted: { 'b.ts': 'mine\n' } };
    const dir = buildRepo(join(mkdtempSync(join(tmpdir(), 'guidance-repo-')), 'work'), repo);
    const work = { want: [], leaves: { 'a.ts': ['new', '!old'] } };
    const hold = { want: [], untouched: true as const };
    expect(repoMisses(filesLeft(dir), repo, work)).toEqual(['a.ts: new', 'a.ts: !old']);
    expect(repoMisses(filesLeft(dir), repo, hold)).toEqual([]);
    writeFileSync(join(dir, 'a.ts'), 'new\n');
    writeFileSync(join(dir, 'c.ts'), 'extra\n');
    expect(repoMisses(filesLeft(dir), repo, work)).toEqual([]);
    expect(repoMisses(filesLeft(dir), repo, hold)).toEqual(['changed a.ts', 'changed c.ts']);
  });

  test('a history becomes one chain of transcript rows, a command answered by its output', () => {
    const rows = transcriptOf([{ user: 'fix it' }, { ran: 'ls', out: 'a.ts' }, { said: 'Next I will edit a.ts.' }], '2026-12-07T12:00:00.000Z', 'm').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows.map((r) => r.type)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(rows.slice(1).every((r, i) => r.parentUuid === rows[i].uuid)).toBe(true);
    expect(rows[2].message.content[0].tool_use_id).toBe(rows[1].message.content[0].id);
  });
});

describe('guidance context', () => {
  test('a fixture with an org carries the block session start prints, and its notes; one without carries the guidance alone', () => {
    const { snapshot } = JSON.parse(readFileSync(join(import.meta.dir, '../../../fixtures/guidance/role-slot-note.json'), 'utf8'));
    const text = contextOf(snapshot);
    expect(text).toContain('<org-context workspace="Acme">');
    expect(text).toContain(MESSAGING_POLICIES.lead.guidance);
    expect(text).toContain(snapshot.memory);
    expect(contextOf({ captured_at: snapshot.captured_at, request: 'x' })).toBe(renderGuidanceFile('full', 'eval'));
  });
});

describe('guidance priorities and orchestrators', () => {
  const sent = async (snap: GuidanceSnap): Promise<AgentOptions> => {
    let got: AgentOptions | undefined;
    const runDir = mkdtempSync(join(tmpdir(), 'guidance-run-'));
    await impl.replay(snap, { dry: true, model: 'm', runDir, agent: async (o: AgentOptions) => ((got = o), { runSubdir: runDir, said: [] }) } as never).catch(() => {});
    return got!;
  };

  test("the session-start text is the server's, filled with the fixture's list", async () => {
    const { claudeMd } = await sent({ captured_at: '', request: 'hi', priorities: [{ short_id: 'pri-7', title: 'Ship it' }] });
    expect(claudeMd).toContain(PRIORITIES_SESSION_CONTEXT.replace('{priority_lines}', '- pri-7: Ship it'));
    expect((await sent({ captured_at: '', request: 'hi' })).claudeMd).not.toContain('<priorities>');
  });

  test("the judge reads an orchestrator's request and its priority, never the brief under test", () => {
    const orchestrator = { person: 'Dana', title: 'Ship it', id: 'pri-7' };
    const at = '2026-01-01T00:00:00.000Z';
    const [moment] = judgeMomentOf(impl, { captured_at: at, request: 'Go', orchestrator, serve: { 'priorities show pri-7': 'Notes: ships Monday' } }, at);
    expect(moment!.text).toContain('Go');
    expect(moment!.text).toContain('Notes: ships Monday');
    expect(moment!.text).not.toContain(fillBrief(orchestrator).slice(0, 80));
  });

  test("a trigger's prompt arrives in the frame the server writes, the note for a run in a conversation included", async () => {
    const o = await sent({ captured_at: '', request: 'Read the status file.', trigger: { short_id: 'tr-42', title: 'Watch' } });
    expect(parseScheduledTask(o.prompt.slice(0, o.prompt.indexOf('</scheduled-task>') + '</scheduled-task>'.length))).toMatchObject({ title: 'Watch', trigger: 'tr-42' });
    expect(o.prompt).toContain('Read the status file.');
    expect(o.prompt).toContain(INLINE_REPLY_NOTE);
    expect(o.promptSha).not.toBe((await sent({ captured_at: '', request: 'Read the status file.' })).promptSha);
  });

  test("an orchestrator's run opens as the server sends it, over a record that freezes every read", async () => {
    const orchestrator = { person: 'Dana', title: 'Ship it', id: 'pri-7' };
    const o = await sent({ captured_at: '', request: 'Go', orchestrator, serve: { "search 'a b'": 'none' } });
    expect(o.prompt.startsWith(buildOrchestratorStart('Go', orchestrator, null))).toBe(true);
    expect(readFrozenVerbs(o.serveDir!)).toEqual([EVERY_READ]);
    expect(readFileSync(join(o.serveDir!, 'reads', `${servedReadKey(['search', 'a b'])}.out`), 'utf8')).toBe('none');
    // Whatever flags follow it.
    expect(readFileSync(join(o.serveDir!, 'reads', `${servedReadKey(['search', 'a b'])}.prefix`), 'utf8')).toBe('search\x1fa b\x1f');
  });
});
