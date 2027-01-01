// A message handed to a trigger that no session has been given yet.
//
// A wake sets the trigger's prompt and run_at; a machine that is asleep takes the
// run hours later. Until the session has it the message is unread, and the next one
// replaces it.

import type { Doc } from "../_generated/dataModel";
import { firingDriven } from "@codecast/shared/contracts/triggerAgent";

type PR = Doc<"pull_requests">;
type Task = Pick<Doc<"agent_tasks">, "status" | "lease_holder" | "lease_expires_at" | "last_run_at">;

/**
 * Does `task` still hold the message this pull request's last wake put on it, with no run having read it?
 *
 * Only a finished run proves that the message was sent, and it alone writes last_run_at. A claim does not: the machine
 * claims first and sends after, so a send that failed or a machine that went offline leaves the claim's stamp on a
 * trigger whose session got nothing. A trigger made by turning the shepherd off and on has finished no run either. The
 * price is that a comment the session did read may be listed once more there, or after a run that failed late.
 */
export function holdsUnread(pr: Pick<PR, "shepherd_last_wake_at">, task: Task | null | undefined): boolean {
  if (!task || firingDriven(task, Date.now()) || pr.shepherd_last_wake_at == null) return false;
  return (task.last_run_at ?? 0) < pr.shepherd_last_wake_at;
}
