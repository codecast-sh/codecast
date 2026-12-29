// What the pass leaves alone (lib/priorityPass mergePriorities): a priority its
// person or its orchestrator holds, and a start the call listener judges. Pure.
import { personHeld, type PriorityProposal } from "@codecast/shared/contracts/priorities";
import { callItemId, shownCalls, type PriorityPassInput } from "./priorityPass";

/**
 * A priority the pass writes nothing of but its place and what is filed under
 * it: the person holds it (personHeld), its orchestrator runs it, or it is
 * evaluating, which its orchestrator or its path settles. Its status, words and
 * links stay, nothing moves off it, and it merges with nothing. The words of
 * one marked needs_rewrite are still written again.
 */
export const passHeld = (p: Parameters<typeof personHeld>[0] & { session_run?: boolean }): boolean => personHeld(p) || !!p.session_run || p.status === "evaluating";

/**
 * Whether a proposed new priority rests on a call the listener has (PassCall
 * `heard`) and nothing else: it holds no session, plan or merge and no task but
 * one made from such a call, and cites an item of one (or, citing none, a heard
 * call is all that could have named it). The listener starts what a call names,
 * so the same call never starts it twice.
 */
export function heardCallStart(input: PriorityPassInput): (prop: PriorityProposal) => boolean {
  const heard = shownCalls(input.calls).filter((c) => c.heard);
  const items = new Set(heard.flatMap((c) => c.action_items.map((_, i) => callItemId(c, i))));
  const tasks = new Set(heard.flatMap((c) => (c.tasks ?? []).map((t) => t.short_id)));
  return (prop) => {
    if (!heard.length || prop.sessions.length || prop.plans.length || prop.merges?.length || prop.tasks.some((t) => !tasks.has(t.id))) return false;
    const cited = prop.calls ?? [];
    return cited.length ? cited.every((id) => items.has(id)) : heard.length === input.calls.length && !input.corrections?.length;
  };
}
