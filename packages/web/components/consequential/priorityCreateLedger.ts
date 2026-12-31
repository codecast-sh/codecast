// The confirm for making a priority from the calls board: a made priority has no undo, so it is never one bare press
// (CLAUDE.md, consequential presses). It starts no agent.
import type { SwitchLedger } from "./ConsequentialSwitch";

/** `from` is what it is made from: a task's short id, or a call's ask. */
export function priorityCreateLedger(title: string, from: { task: string } | { ask: true }): SwitchLedger {
  return {
    name: "New priority",
    subject: title,
    shift: null,
    figures: [],
    rows: [
      "task" in from ? { k: "Holds", v: `${from.task}, off your other priorities` } : { k: "Takes up", v: "This call's ask" },
      { k: "Placed", v: "Last on your list" },
    ],
    confirm: "Make priority",
    keep: "Cancel",
  };
}
