// The <priorities> text a session starts with, built on the server per person
// and sent in org.where (orgWhere.ts) for the CLI to inject (cli
// stableContext): Prompt 4 (design doc pl-1202, prompts/in-session.md) with
// their own active priorities in rank order. Leaf, no function definitions.

import type { Doc, Id } from "../_generated/dataModel";
import { effectivePriorityOrder } from "@codecast/shared/contracts/priorities";
import { activeGroup } from "./priorityGroup";
import { readerFor } from "./priorityAccess";
import { PRIORITIES_SESSION_CONTEXT, priorityLines } from "./prioritiesContextText";

/**
 * The <priorities> text for a session whose owner is `owner`, read by
 * `caller` (the token org.where was asked with), in the workspace its
 * priorities file in: Prompt 4 with the owner's
 * active priorities there (set aside, done, quiet and merged ones are not
 * active), in their order; a caller who is not the owner (a session a
 * teammate owns, run on the caller's machine) gets only those the caller may
 * read, so nothing private to the owner leaves for another person. Never
 * anyone else's priorities. `for_other`
 * says the text lists someone other than the caller, so a cached copy is not
 * reused for the caller's next session.
 */
export async function prioritiesContextFor(
  ctx: { db: any },
  caller: Id<"users">,
  owner: Id<"users">,
  workspace: string,
): Promise<{ text: string; for_other: boolean }> {
  let rows = await activeGroup(ctx, owner, workspace);
  const theirs = String(caller) !== String(owner);
  if (theirs) {
    const reader = await readerFor(ctx, caller);
    const readable: Doc<"priorities">[] = [];
    for (const p of rows) if (await reader.canRead(p)) readable.push(p);
    rows = readable;
  }
  return { text: PRIORITIES_SESSION_CONTEXT.replace("{priority_lines}", () => priorityLines(effectivePriorityOrder(rows))), for_other: theirs };
}
