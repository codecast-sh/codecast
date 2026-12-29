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
 * Whether a proposed new priority was started from calls the listener has
 * (PassCall `heard`): the reply cites action items for it, and every one is of
 * such a call. The listener starts what those calls name, so none starts twice.
 * It reads the ids the reply cites and guesses at nothing else: a proposal that
 * cites none starts, and the prompt is what keeps a call's work out of it. The
 * sessions of one refused stay unfiled, which later passes read again.
 */
export function startsFromHeardCall(input: PriorityPassInput): (prop: Pick<PriorityProposal, "calls">) => boolean {
  const heard = new Set(shownCalls(input.calls).filter((c) => c.heard).flatMap((c) => c.action_items.map((_, i) => callItemId(c, i))));
  return (prop) => !!prop.calls?.length && prop.calls.every((id) => heard.has(id));
}
