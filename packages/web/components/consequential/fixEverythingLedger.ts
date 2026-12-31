// The review behind the blocked banner's Fix everything: it restarts paid agent
// sessions, some on another agent or machine, so it is never one bare press
// (AGENTS.md, consequential presses).
import { tActive } from "@codecast/shared/i18n";
import type { SwitchLedger, SwitchRow } from "./ConsequentialSwitch";

export type FixPlan = {
  continues: number;
  compacts: number;
  /** The accounts the continues switch to; none when they stay where they are. */
  accounts: string[];
  toClaude: number;
  moves: Array<{ machine: string; count: number }>;
  /** Sessions no press here can bring back now. */
  left: number;
};

export const fixCount = (p: FixPlan) => p.continues + p.compacts + p.toClaude + p.moves.reduce((n, m) => n + m.count, 0);

export function fixEverythingLedger(p: FixPlan): SwitchLedger {
  const count = fixCount(p);
  const rows: SwitchRow[] = [];
  if (p.continues > 0) rows.push({ k: tActive("Continue"), v: String(p.continues), list: [...new Set(p.accounts)] });
  if (p.compacts > 0) rows.push({ k: tActive("Compact"), v: String(p.compacts) });
  if (p.toClaude > 0) rows.push({ k: tActive("Codex to Claude"), v: String(p.toClaude), tone: "warn" });
  for (const m of p.moves) rows.push({ k: tActive("Move"), v: tActive("{count} to {machine}", m) });
  if (p.left > 0) rows.push({ k: tActive("Left as is"), v: String(p.left) });
  return {
    name: tActive("Fix everything"),
    subject: tActive("Blocked and waiting sessions"),
    shift: null,
    figures: [{ value: String(count), label: tActive("sessions restart"), tone: "warn" }],
    rows,
    stop: tActive("Stop on each session"),
    confirm: tActive("Fix {count}", { count }),
    keep: tActive("Cancel"),
  };
}
