// A message handed to a trigger that nobody has picked up yet.
//
// A wake sets the trigger's prompt and run_at; a machine that is asleep takes the
// run hours later. Until then the message is unread, and the next one replaces it.

import type { Doc } from "../_generated/dataModel";

type PR = Doc<"pull_requests">;
type Task = Pick<Doc<"agent_tasks">, "status" | "run_at" | "last_run_at" | "firing_claimed_at">;

/**
 * Does `task` still hold the message this pull request's last wake put on it, with no run having read it?
 *
 * It has a run_at, and neither the claim (firing_claimed_at) nor a finished run (last_run_at) is as late as
 * `p.shepherd_last_wake_at`. A claim stamps firing_claimed_at; a failed run's retry and a run parked at a usage limit
 * are scheduled again with a run_at but keep that stamp, so they read as picked up: the run began, and its session
 * holds the message. An event trigger a run has finished has no run_at.
 */
export function holdsUnread(pr: Pick<PR, "shepherd_last_wake_at">, task: Task | null | undefined): boolean {
  if (!task || task.status === "running" || task.run_at == null || pr.shepherd_last_wake_at == null) return false;
  return Math.max(task.last_run_at ?? 0, task.firing_claimed_at ?? 0) < pr.shepherd_last_wake_at;
}
