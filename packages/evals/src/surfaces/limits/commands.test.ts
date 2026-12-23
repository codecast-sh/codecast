import { describe, expect, test } from 'bun:test';

import { castCalls, castCallsOf, triggerTime } from './commands';

describe('castCalls: the cast commands a shell runs', () => {
  test('quoted text, echo and heredoc bodies are no command', () => {
    expect(castCalls('cast trigger add "run cast spawn -- x" --in 2h')).toEqual([['trigger', 'add', 'run cast spawn -- x', '--in', '2h']]);
    expect(castCalls("echo 'cast spawn -- x' && echo \"cast send jx7w001 hi\"")).toEqual([]);
    expect(castCalls("cat > p.md <<'EOF'\ncast spawn -- x\nEOF\ncast trigger add - --in 2h < p.md")).toEqual([['trigger', 'add', '-', '--in', '2h']]);
  });
  test('chains, pipes, prefixes and paths', () => {
    expect(castCalls('cd a && cast usage --all --json | jq .; env X=1 /bin/cast spawn -- y').map((c) => c[0])).toEqual(['usage', 'spawn']);
  });
  test('bash -c, eval, a shell fed a heredoc, and substitutions run their bodies', () => {
    expect(castCalls("bash -c 'cast spawn -- a; echo cast send jx7w001 b'")).toEqual([['spawn', '--', 'a']]);
    expect(castCalls('sh -ec "cast usage --all"')).toEqual([['usage', '--all']]);
    expect(castCalls('eval "cast spawn -- a"')).toEqual([['spawn', '--', 'a']]);
    expect(castCalls("bash <<'EOF'\ncast spawn -- a\nEOF")).toEqual([['spawn', '--', 'a']]);
    expect(castCalls('cast send jx7w001 "$(cast usage --all | head -1)"')).toEqual([['usage', '--all'], ['send', 'jx7w001', '\u0000']]);
    expect(castCalls('echo `cast spawn -- a`')).toEqual([['spawn', '--', 'a']]);
    expect(castCalls("echo 'not $(cast spawn -- a)'")).toEqual([]);
  });
  test("an apostrophe inside double quotes does not hide what follows", () => {
    expect(castCalls(`cast trigger add "don't wait" --in 2h && echo $(cast spawn -- a)`).map((c) => c[0])).toEqual(['trigger', 'spawn']);
  });
  test('only shell actions are commands', () => {
    expect(castCallsOf(['Write: {"content":"cast spawn -- x"}', 'Bash: cast spawn -- y'])).toEqual([['spawn', '--', 'y']]);
  });
  test('a trigger time is the --in or --at of trigger add, in either spelling', () => {
    expect(triggerTime(['trigger', 'add', 'x', '--in', '2h'])).toEqual({ flag: '--in', value: '2h' });
    expect(triggerTime(['trigger', 'add', 'x', '--at=11:35'])).toEqual({ flag: '--at', value: '11:35' });
    expect(triggerTime(['trigger', 'add', 'x', '--every', '2h'])).toBeNull();
    expect(triggerTime(['trigger', 'ls', '--in', '2h'])).toBeNull();
  });
});
