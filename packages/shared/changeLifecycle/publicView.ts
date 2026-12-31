// A lifecycle as a stranger with a public link reads it (docs/architecture/changes.md CH2, CH14): the same stages and now,
// with no person, role or cause that names something of the workspace. Pure, with relative imports only.
import type { ChangeFacts, LifecycleStage, UnreadCause } from "./lifecycle";
import { STAGE_STANDS } from "./words";

/** A now's word without the person or the role it names. */
export function publicWord(word: string): string {
  if (/^asks /.test(word)) return "asks a person";
  if (/ call$/.test(word)) return "waits for approval";
  if (/^with /.test(word)) return "with a person";
  return /^stopped by /.test(word) ? "stopped" : word;
}

const CAUSE: Record<UnreadCause, string> = { loading: "Not recorded", unreadable: "Not public", none: "Not recorded" };

/** What a stage that shows no time is, where a reader could not tell from its bar: one the change does not pass through, or why it is unknown. */
export function publicNote(stage: Pick<LifecycleStage, "id" | "state">, facts: Pick<ChangeFacts, "unread" | "reach_read">): string | null {
  if (stage.state === "skipped") return STAGE_STANDS.skipped!;
  if (stage.state !== "unknown") return null;
  const unread = facts.unread ?? {};
  const cause = stage.id === "work" || stage.id === "check" || stage.id === "land" ? unread[stage.id] ?? unread.land
    : facts.reach_read === "read" ? undefined : facts.reach_read;
  return CAUSE[cause ?? "none"];
}
