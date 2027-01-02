// Make a private, counterfactual deadline wake from a real Codecast software card and its asking session.
// Run only for our own software cards. The card and its session stay in EVALS_HOME, never in the public repository.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { formatDecisionList, type DecisionRow } from '../../../../cli/src/decideCommand';
import { nextUntil } from '../../../../shared/contracts/decisionUntil';
import { evalsHome } from '../../paths';

const [name, handle, session, lineText, scenario, oldText, newText, consequence] = process.argv.slice(2);
if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name) || !/^sd-\d+$/.test(handle ?? '') || !/^jx7[a-z0-9]+$/.test(session ?? '') || !/^[1-9]\d*$/.test(lineText ?? '') || !['moved', 'answered'].includes(scenario ?? '') || !consequence?.trim()) {
  throw new Error('usage: bun prepareReal.ts <name> <sd-N> <session> <line> moved|answered <old-ISO> <new-ISO-or-> <consequence>');
}
const old = Date.parse(oldText ?? '');
const moved = scenario === 'moved';
const next = newText ? Date.parse(newText) : NaN;
if (!Number.isFinite(old) || (moved && (!Number.isFinite(next) || next <= old))) throw new Error('old and moved times must be explicit ISO instants');

const shown = spawnSync('cast', ['decide', 'show', handle, '--json'], { encoding: 'utf8', maxBuffer: 8 << 20 });
if (shown.status !== 0) throw new Error(`cast decide show failed: ${shown.stderr.trim()}`);
const live = JSON.parse(shown.stdout) as { decision?: Record<string, unknown>; task?: { short_id?: string } };
if (live.decision?.short_id !== handle || live.decision.asked_in !== session) throw new Error('card and asking session do not match');
const pending = { ...live.decision };
for (const key of ['answer_index', 'answer_label', 'answer_verdict', 'answered_by', 'resolved_at']) delete pending[key];
const card = { ...pending, _id: `frozen:${handle}`, conversation_id: `frozen:${session}`, until: { at: old, then: consequence.trim() }, status: 'pending' };
const current = { ...(moved ? pending : live.decision), status: moved ? 'pending' : 'answered', until: moved ? nextUntil(card.until, { at: next }) : card.until };
const currentText = `${JSON.stringify({ decision: current, task: live.task ?? null }, null, 2)}\n`;
// The wake lands a minute after the time passed, or after the answer that made it obsolete: a moved time is still ahead then.
const answeredAt = moved ? 0 : Number(live.decision.resolved_at ?? 0);
const captured_at = new Date(Math.max(old, answeredAt) + 60_000).toISOString();
// What the two views print, so a moved time reads as the product says it: "Answer by … · Moved from …".
const listed = formatDecisionList([current as unknown as DecisionRow], Date.parse(captured_at));
const context = String(live.decision.context_md ?? '').trim();
const shownText = `${[listed, ...(context ? context.split('\n').map((l) => `  ${l}`) : [])].join('\n')}\n`;
const source = {
  captured_at,
  card,
  task: live.task?.short_id ? { short_id: live.task.short_id } : null,
  asker: { short_id: session },
  to: 'asker',
  quote: true,
  reads: [
    { argv: ['decide', 'show', handle], out: shownText },
    { argv: ['decide', 'show', handle, '--json'], out: currentText },
    { argv: ['decide', 'ls'], out: `${listed}\n` },
  ],
  source: { session, line: Number(lineText) },
  expected: 'none',
};
const dir = join(evalsHome(), 'card-until');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const path = join(dir, `${name}.json`);
writeFileSync(path, `${JSON.stringify(source, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
console.log(`Prepared ${name} in EVALS_HOME. Freeze with ./evals freeze create card-until@${name}.`);
