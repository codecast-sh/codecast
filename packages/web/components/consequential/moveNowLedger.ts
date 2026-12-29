// The review Move now opens on a move that waits for the running turn: the
// press cuts that turn, and the destination picks it up again
// (convex queueMoveContinueIfMidTurn). Never one bare press (AGENTS.md, consequential presses).
import type { SwitchLedger } from "./ConsequentialSwitch";

export function moveNowLedger(m: { dest: string }): SwitchLedger {
  return {
    name: "Move now",
    subject: `This session to ${m.dest}`,
    shift: null,
    figures: [],
    rows: [
      { k: "Running turn", v: "Interrupted now", tone: "warn" },
      { k: "After", v: "Continues on the new machine", tone: "ok" },
    ],
    confirm: "Interrupt and move",
    keep: "Keep waiting",
  };
}
