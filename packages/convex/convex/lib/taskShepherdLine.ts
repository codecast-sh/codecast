// What a task's Shepherd line says, from the row and the trigger that carries its messages. Pure: the web page, the
// CLI and the tests read the same answer.

import type { Doc } from "../_generated/dataModel";
import { beingRead, delivered, holdsUnread, limitFreeAt, TASK_WAKES_PER_HOUR } from "./taskShepherdWake";

type Row = Doc<"task_shepherds">;

/** idle: watching, nothing waits. waiting: something waits for a message. sent: a message is out, no run has read it.
 *  told: the last message was read. limited: the hour is spent. paused: its trigger is paused, what waits is kept. off. */
export type ShepherdState = "off" | "idle" | "waiting" | "sent" | "told" | "limited" | "paused";

export type ShepherdLine = {
  state: ShepherdState;
  /** What waits for a message. */
  waiting: number;
  /** When the hour allows the next message, while limited. */
  limited_until?: number;
  per_hour: number;
  /** What is kept because it may not wake the session: who and where, what they did, why it did not wake it, and the comment itself when it is one. */
  kept?: Array<{ who?: string; where: string; what: "comment" | "reopened" | "assigned" | "edited" | "unblocked"; why: "role" | "unnamed"; comment_id?: string }>;
};

export function shepherdLine(row: Row, trigger: Pick<Doc<"agent_tasks">, "status" | "run_at" | "last_run_at" | "firing_claimed_at"> | null, stamps: number[], now: number): ShepherdLine {
  // What the last message carried is told already once a run read it, or while one is reading it, settled or not.
  const told = delivered(row, trigger) || beingRead(row, trigger);
  // What is kept is shown until the person sends it: a message that was read does not drop it.
  const kept = (row.kept ?? []).map((k) => ({ ...(k.who ? { who: k.who } : {}), where: k.where, what: k.comment_id ? ("comment" as const) : (k.reason ?? "edited"), why: k.why, ...(k.comment_id ? { comment_id: String(k.comment_id) } : {}) }));
  const base = { per_hour: TASK_WAKES_PER_HOUR, ...(kept.length ? { kept } : {}) };
  // A closed task keeps what it held for a reopen, and draws none of it while it is off: nothing can be told to a session then.
  if (!row.enabled) return { state: "off", waiting: 0, per_hour: TASK_WAKES_PER_HOUR };
  const waits = row.waits ?? [];
  const fresh = told ? waits.filter((w) => w.at > row.sent_at!).length : waits.length;
  if (trigger?.status === "paused") return { state: "paused", waiting: fresh, ...base };
  if (told && fresh === 0) return { state: "told", waiting: 0, ...base };
  if (row.sent_at != null && holdsUnread(row, trigger)) return { state: "sent", waiting: fresh, ...base };
  if (fresh === 0) return { state: "idle", waiting: 0, ...base };
  const at = limitFreeAt(stamps.filter((s) => now - s < 3_600_000));
  return at != null && at > now ? { state: "limited", waiting: fresh, limited_until: at, ...base } : { state: "waiting", waiting: fresh, ...base };
}
