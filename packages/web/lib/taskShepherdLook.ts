// What a task's shepherd line draws (components/tasks/ShepherdMark): one quiet mark, or nothing.
import type { TaskShepherdLineRow } from "../hooks/useSyncTaskShepherd";

/** The kept things no comment carries: a reopen, a reassignment or an edit the tracker did not name a person for. */
export const keptChangesOf = (line: TaskShepherdLineRow | undefined) => (line?.kept ?? []).filter((k) => !k.comment_id);

export type ShepherdLook = "on" | "paused" | "off" | "teammate";

/** The mark this line draws, or null for a line that says nothing: no shepherd, a person's own stop, a finished task. */
export function shepherdLookOf(line: TaskShepherdLineRow | undefined): ShepherdLook | null {
  if (!line) return null;
  if (!line.enabled) return line.off_reason && line.off_reason !== "person" && line.off_reason !== "done" && line.off_reason !== "dropped" && line.session ? "off" : null;
  if (!line.state) return "teammate";
  return line.state === "paused" ? "paused" : "on";
}
