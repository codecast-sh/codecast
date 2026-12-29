// A run's subject that is out of usage may be back in days: on 2026-12-29 ten changes waited hours at Fix findings for
// sessions out until Jan 4. Past a grace the run does the station itself, in its own worktree, and tells the session.
import type { NodeOutcome } from "./types.js";
import { runWorktreePath, type Subject } from "./subjectStation.js";

/** How long the subject may sit out of usage before the run does the station: an account switch takes minutes. */
export const SUBJECT_LIMIT_MS = 10 * 60_000;

/** The subject read out of usage, poll after poll; `over` once it has for `limitMs` (never, when none is given). */
export class LimitWatch {
  private since = 0;
  constructor(private readonly limitMs: number | undefined) {}
  over(parkedOn: string | null): boolean {
    if (parkedOn !== "limit" || this.limitMs === undefined) { this.since = 0; return false; }
    return Date.now() - (this.since ||= Date.now()) >= this.limitMs;
  }
}

/** After a wait that ended with `subject_limited` in the context: the station done by a hand of the run's own (`byHand`). Any other wait's outcome stands. */
export async function takeOverIfLimited(o: {
  outcome: NodeOutcome; context: Record<string, string>; node: { id: string; label: string }; subject: Subject; cwd: string; found: string;
  tell: (body: string) => Promise<unknown>; byHand: (tree: string) => Promise<NodeOutcome>;
}): Promise<NodeOutcome> {
  const { context, node, subject } = o;
  if (!context["subject_limited"]) return o.outcome;
  delete context["subject_limited"];
  const tree = await runWorktreePath(o.cwd, context["worktree"]);
  if (!tree) {
    context["last_error"] = `${subject.shortId} is out of usage and the run's worktree is gone, so nobody can work on what the run found.${o.found}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  console.log(`  ${subject.shortId} is out of usage: the run works on ${node.label} itself`);
  await o.tell(`You ran out of usage, so the run is doing ${node.label} itself on its own copy of the change. Leave this change's branch alone: nothing in the brief before this is yours to do any more, and the run tells you how it ends.`);
  return o.byHand(tree);
}
