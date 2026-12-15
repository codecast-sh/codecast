// The confirm for making a priority from the calls board: for an owner in the priority-sessions rollout the server
// starts the new priority's own agent session at once (convex priorityCreate doCreate → ensurePrioritySession), and a
// made priority has no undo, so it is never one bare press (CLAUDE.md, consequential presses).
import type { SwitchLedger } from "./ConsequentialSwitch";

/**
 * `startsAgent`: the person is in the priority-sessions rollout (their `priority_sessions` experiment), so this one
 * starts its own. `from` is what it is made from: a task's short id, or a call's ask.
 */
export function priorityCreateLedger(title: string, from: { task: string } | { ask: true }, startsAgent: boolean): SwitchLedger {
  return {
    name: "New priority",
    subject: title,
    shift: null,
    figures: [],
    rows: [
      "task" in from ? { k: "Holds", v: `${from.task}, off your other priorities` } : { k: "Takes up", v: "This call's ask" },
      { k: "Its agent", v: startsAgent ? "Starts now" : "None", ...(startsAgent ? { tone: "warn" as const } : {}) },
      { k: "Placed", v: "Last on your list" },
    ],
    ...(startsAgent ? { stop: "Set aside, then kill its session" } : {}),
    confirm: "Make priority",
    keep: "Cancel",
  };
}
