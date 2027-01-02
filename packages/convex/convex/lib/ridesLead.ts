import { finishedChild, waitReachedPeople } from "@codecast/shared/contracts";
import { ownersOf } from "@codecast/shared/contracts/sessionOwners";
import { ownersModelOn, sessionOwnerFactsOf } from "../sessionOwners";

/** A nested row that speaks through its lead. One that stands as a card of its own needs its own verdict: adopted into
 *  the inbox (ct-113549), owned by a person or left to its starter, or with a wait that reached its person. */
export async function ridesLead(ctx: any, conv: any): Promise<boolean> {
  if (!(conv.is_subagent || conv.is_workflow_sub) || conv.inbox_adopted_at) return false;
  if (waitReachedPeople(conv)) return false;
  // Released by its parent's end and finished: in nobody's inbox.
  if (finishedChild(conv)) return true;
  if (!(await ownersModelOn(ctx, conv))) return true;
  const { people, implicitStarter } = ownersOf(await sessionOwnerFactsOf(ctx, conv));
  return !people.length && !implicitStarter;
}
