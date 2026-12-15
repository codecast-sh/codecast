import { describe, expect, test } from 'bun:test';
import { foldToolRuns, isFoldableToolCall } from './toolRuns';

// ct-112099: a `cast send` relays the viewer's words to another session, so the
// phone shows it rather than folding it into a "N steps" row (replay
// rp-39383@2:07:13 took two expands on the web to confirm one went out).

const HEREDOC = "cast send jx75v3dn - <<'EOF'\nSagar authorizes raising concurrency from two to FOUR workers.\nEOF";
let n = 0;
const call = (name: string, input: Record<string, unknown>) => ({ id: `s${++n}`, name, input: JSON.stringify(input) });
const tools = (_id: string, ...tool_calls: ReturnType<typeof call>[]) => ({ _id, role: 'assistant', content: '', tool_calls });
const skip = () => false;

describe('a cast send is never folded on the phone', () => {
  test('a Bash send', () => {
    const send = call('Bash', { command: HEREDOC });
    expect(isFoldableToolCall(send)).toBe(false);
    const runs = foldToolRuns([tools('a1', call('Read', { file_path: '/x/a.ts' })), tools('a2', send)], skip);
    expect(runs.has('a2')).toBe(false);
  });

  test('a send inside a Codex exec step', () => {
    const exec = call('exec', { input: `await tools.exec_command({cmd: ${JSON.stringify(HEREDOC)}});` });
    expect(isFoldableToolCall(exec)).toBe(false);
    const runs = foldToolRuns([tools('a1', call('Read', { file_path: '/x/a.ts' })), tools('a2', exec)], skip);
    expect(runs.has('a2')).toBe(false);
  });

  test('other cast commands still fold', () => {
    expect(isFoldableToolCall(call('Bash', { command: 'cast read jx75v3dn 10:20' }))).toBe(true);
    expect(isFoldableToolCall(call('Bash', { command: 'cast task ls' }))).toBe(true);
  });
});
