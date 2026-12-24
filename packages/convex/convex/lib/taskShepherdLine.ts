// What a task's Shepherd line says, from the row and the trigger that carries its messages. Pure: the web page, the
// CLI and the tests read the same answer.

import type { Doc } from "../_generated/dataModel";
import { delivered, holdsUnread, limitFreeAt, TASK_WAKES_PER_HOUR } from "./taskShepherdWake";
import { KEPT_TEXT, type KeptWhy } from "./taskWakeAuthor";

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
  kept?: string;
};

export function shepherdLine(row: Row, trigger: Pick<Doc<"agent_tasks">, "status" | "run_at" | "last_run_at" | "firing_claimed_at"> | null, stamps: number[], now: number): ShepherdLine {
  const base = { per_hour: TASK_WAKES_PER_HOUR, ...(row.kept_why ? { kept: KEPT_TEXT[row.kept_why as KeptWhy] ?? row.kept_why } : {}) };
  if (!row.enabled) return { state: "off", waiting: 0, ...base };
  const waits = row.waits ?? [];
  const fresh = row.sent_at != null && delivered(row, trigger) ? waits.filter((w) => w.at > row.sent_at!).length : waits.length;
  if (trigger?.status === "paused") return { state: "paused", waiting: fresh, ...base };
  if (row.sent_at != null && delivered(row, trigger) && fresh === 0) return { state: "told", waiting: 0, ...base };
  if (row.sent_at != null && holdsUnread(row, trigger)) return { state: "sent", waiting: fresh, ...base };
  if (fresh === 0) return { state: "idle", waiting: 0, ...base };
  const at = limitFreeAt(stamps.filter((s) => now - s < 3_600_000));
  return at != null && at > now ? { state: "limited", waiting: fresh, limited_until: at, ...base } : { state: "waiting", waiting: fresh, ...base };
}
