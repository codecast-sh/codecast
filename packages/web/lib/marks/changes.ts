import type { PriorityChangeKind } from "@codecast/shared/contracts/priorityCard";
import type { MarkDef } from "./types";

// The priorities pass's change icons, one per kind on its decision card
// (components/decisions/PriorityChangeCard.tsx).
const mark = (id: string, name: string, meaning: string): MarkDef => ({ id: `change.${id}`, name, meaning, group: "Priorities pass" });

export const changeMarks: MarkDef[] = [
  mark("move_up", "Moved up", "The priority moves higher in your list"),
  mark("move_down", "Moved down", "The priority moves lower in your list"),
  mark("rename", "Rename", "A new name for the priority"),
  mark("new_priority", "New priority", "A priority added to your list"),
  mark("done", "Priority done", "The priority is finished"),
  mark("reopen", "Reopened", "A finished priority opens again"),
  mark("serves", "Serves another goal", "The priority counts toward a different goal"),
  mark("merge", "Merged", "Another priority folds into this one"),
];

/** The mark a change row draws: a move by the way it goes. */
export function changeMarkId(kind: PriorityChangeKind, down: boolean): string {
  if (kind === "move") return down ? "change.move_down" : "change.move_up";
  return `change.${kind}`;
}
