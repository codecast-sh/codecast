import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AgentResult } from '../surface';

// What an agent run did, as the commands and tool calls of its own loop, read
// from the streams the harness keeps. A run of several turns keeps one stream
// per turn (stream.jsonl, stream2.jsonl, ...), so a reader that opens only
// stream.jsonl never sees what the agent did after a later message reached it.
// This is a tool file, not a surface's: a base worktree grades with it as it
// is here, so both sides of a comparison read a run the same way.

/** The file-name suffix of turn `i` (0-based): turn 1 writes stream.jsonl and out.json, turn N streamN.jsonl and outN.json. */
export const turnSuffix = (i: number): string => (i === 0 ? '' : String(i + 1));

/** Every turn's stream text, in order, up to the first turn that has none. */
export function streamsOf(runSubdir: string): string[] {
  const out: string[] = [];
  for (let i = 0; ; i++) {
    const file = join(runSubdir, `stream${turnSuffix(i)}.jsonl`);
    if (!existsSync(file)) return out;
    try {
      out.push(readFileSync(file, 'utf8'));
    } catch {
      return out;
    }
  }
}

/** The top-level tool calls of one stream, in order, as `Tool: input` (`Bash: <command>` for the shell). */
export function actionsIn(stream: string): string[] {
  const out: string[] = [];
  for (const line of stream.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type !== 'assistant' || e.parent_tool_use_id) continue;
    for (const c of e.message?.content ?? []) {
      if (c?.type !== 'tool_use') continue;
      const input = c.input ?? {};
      out.push(`${c.name}: ${typeof input.command === 'string' ? input.command : JSON.stringify(input)}`);
    }
  }
  return out;
}

/** Every turn's tool calls, one list per turn. */
export const actionsByTurn = (agent: Pick<AgentResult, 'runSubdir'>): string[][] => streamsOf(agent.runSubdir).map(actionsIn);

/** Every top-level tool call of the run, every turn, in order. */
export const actionsOf = (agent: Pick<AgentResult, 'runSubdir'>): string[] => actionsByTurn(agent).flat();
