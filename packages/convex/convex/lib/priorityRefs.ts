// A priority's links as every reader reads them (pl-1199): its `refs`, and,
// while the row still holds the milestones the backfill (priorityStepsToRefs)
// has not reached yet, the tasks those milestones name. Pure, and a leaf, so
// the access layer reads links the same way the write paths do.

import type { Doc } from "../_generated/dataModel";
import type { PriorityLinkBy, PriorityLinkRef } from "@codecast/shared/contracts/priorities";

type Priority = Doc<"priorities">;
type Step = NonNullable<Priority["steps"]>[number];

/** Who linked a milestone's task: the person, when they set anything on the milestone (its tier, title or done state); else the pass. */
const stepBy = (s: Step): PriorityLinkBy => (s.tier_set_by === "person" || s.title_set_by === "person" || s.done_set_by === "person" ? "person" : "pass");

/**
 * Each task ref a row's live (not dropped) milestones name, with its
 * milestone's key, in milestone order: a task two milestones name appears
 * twice. What the backfill writes into `refs`, and what refsOf reads until it
 * has. Delete with `steps` once the backfill has run (ct-109646).
 */
export function stepTaskRefs(steps: Priority["steps"]): Array<{ step: string; ref: PriorityLinkRef }> {
  return (steps ?? []).filter((s) => !s.dropped).flatMap((s) => s.refs.flatMap((r) => (r.kind === "task" ? [{ step: s.key, ref: { kind: "task" as const, id: r.id, by: stepBy(s) } }] : [])));
}

/**
 * A priority's links, of one kind or all: its refs, then each task its live
 * milestones name that they do not, once. So a row the backfill has not
 * reached yet shows, settles, merges and dedups by the tasks it had. The
 * plans the old rules gave its milestones need reads, so they join only at
 * the backfill. Rows outside the priority's workspace are dropped by every
 * reader as it reads them, the milestones' as much as the refs'.
 */
export function refsOf(p: Pick<Priority, "refs" | "steps">, kind?: PriorityLinkRef["kind"]): PriorityLinkRef[] {
  const out = [...(p.refs ?? [])];
  for (const { ref } of stepTaskRefs(p.steps)) if (!out.some((x) => x.kind === ref.kind && x.id === ref.id)) out.push(ref);
  return kind ? out.filter((r) => r.kind === kind) : out;
}
