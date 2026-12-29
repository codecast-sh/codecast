// The review before a running session continues on a team machine (an agent
// box or a teammate's shared machine). The handoff (devices.
// performReparentSessionToDevice) runs it under the machine's account, so
// that account can read its history; the person who moved it stays an owner,
// and the old machine stops it. Never one bare press (AGENTS.md, consequential presses).
import type { SwitchLedger } from "./ConsequentialSwitch";

export type TeamMachineMove = {
  /** The machine it continues on, as menus name it. */
  machine: string;
  /** The person the machine runs as, or null for a team agent box. */
  runner: string | null;
  /** The session's title, or how many sessions. */
  subject: string;
  /** The machine it runs on now, when known. */
  from?: string | null;
};

/** Who a team machine runs as for the move review: null for a team agent box
 *  (even when it has a bot display name like "Aivery", since team admins can
 *  read its history), or the teammate's runner_name for a shared personal machine. */
export function teamMachineRunner(machine: { bot_name?: string | null; runner_name?: string | null }): string | null {
  return machine.bot_name ? null : (machine.runner_name ?? null);
}

export function teamMachineMoveLedger(m: TeamMachineMove): SwitchLedger {
  const first = m.runner?.split(" ")[0] ?? null;
  return {
    name: `Continue on ${m.machine}`,
    subject: m.subject,
    shift: null,
    figures: [],
    rows: [
      { k: "Runs as", v: first ? `${first}'s account` : "The team's agent box", tone: "warn" },
      { k: "History", v: first ? `${first} can read it` : "Team admins can read it", tone: "warn" },
      { k: "You", v: "Stay an owner", tone: "ok" },
      { k: "Here", v: m.from ? `Stops on ${m.from}` : "Stops where it runs" },
      { k: "Edits", v: "Uncommitted ones stay here" },
      { k: "To undo", v: "Move it back from this menu" },
    ],
    confirm: "Continue there",
    keep: "Cancel",
  };
}
