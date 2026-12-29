// The review Move now opens on a move that waits for the running turn: the
// press cuts that turn, and the destination picks it up again
// (convex queueMoveContinueIfMidTurn). Never one bare press (AGENTS.md, consequential presses).
import type { TranslateFn } from "@codecast/shared/i18n";
import type { SwitchLedger } from "./ConsequentialSwitch";

export function moveNowLedger(m: { dest: string }, t: TranslateFn): SwitchLedger & { keep: string } {
  return {
    name: t("Move now"),
    subject: t("This session to {dest}", { dest: m.dest }),
    shift: null,
    figures: [],
    rows: [
      { k: t("Running turn"), v: t("Interrupted now"), tone: "warn" },
      { k: t("After"), v: t("Continues on the new machine"), tone: "ok" },
    ],
    confirm: t("Interrupt and move"),
    keep: t("Keep waiting"),
  };
}
