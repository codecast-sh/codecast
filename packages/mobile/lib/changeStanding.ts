// What the phone lays on a change before its lifecycle reads it (docs/architecture/changes.md CH5), where the web's own
// readings leave a gap for the moment before the server answers, or a name out.
import { isPrivateLink, type CodeChangeDecision } from '@codecast/shared/contracts/codeChange';
import { attemptsOf, liveRows, seen } from '@codecast/web/lib/changes/page';
import type { CodeChangeView, SpokenRun } from '@codecast/web/lib/changes/record';

/**
 * The change once the card its run stood at was put away unanswered: the server ends that run there and then (convex
 * sessionDecisions, "gate dismissed"), and the reader who pressed Dismiss is told so at once. What the run's graph said
 * of the open card is no longer so.
 */
export function afterDismissal(change: CodeChangeView, spoken: SpokenRun | null): { change: CodeChangeView; spoken: SpokenRun | null } {
  const run = attemptsOf(change).speaks;
  if (!run || run.gate_decision_status !== 'dismissed' || run.status === 'failed' || run.status === 'completed') return { change, spoken };
  const ended = { ...run, status: 'failed', fail_reason: 'gate dismissed' };
  return { change: { ...change, runs: change.runs?.map((r) => (!isPrivateLink(r) && r._id === run._id ? (ended as typeof r) : r)) }, spoken: null };
}

/**
 * What each target runs, for a change that may have been taken back on main. Its own deploy stays "live" on the record
 * after a revert, so a reverted one shows what the target runs now: a version without it, or, until the revert goes out,
 * its own, which is no good news and has no check.
 */
export function runningRows(change: Pick<CodeChangeView, 'reach' | 'reverted_at'>): Array<ReturnType<typeof liveRows>[number] & { stale?: boolean }> {
  const rows = liveRows(change);
  if (!change.reverted_at) return rows;
  return rows.map((r) => {
    const now = r.back ? null : change.reach?.targets.find((x) => x.target === r.target)?.now;
    return now && now.sha !== r.at.sha ? { ...r, back: true, at: now } : { ...r, stale: !r.back };
  });
}

/** Whose call an open card is, by name, where one teammate was asked; `null` when nothing names them. */
export function askedName(change: CodeChangeView, people: ReadonlyArray<{ _id: string; name?: string; display_name?: string }>): string | null {
  const asked = seen<CodeChangeDecision>(change.decision)?.asked_user_ids ?? [];
  const who = asked.length === 1 ? people.find((p) => p._id === String(asked[0])) : undefined;
  return who?.name ?? who?.display_name ?? null;
}

/** The run's own reading of an open card, with the teammate it asks named. */
export const namingHolder = (spoken: SpokenRun | null, holder: string | null): SpokenRun | null =>
  holder && spoken?.facts?.state === 'gate' && !spoken.facts.mine && !spoken.facts.who ? { ...spoken, facts: { ...spoken.facts, who: holder } } : spoken;
