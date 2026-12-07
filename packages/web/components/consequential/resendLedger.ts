// The confirm for sending again a message the daemon stopped delivering after a
// write that may have reached the agent (shared/contracts/deliveryFailed): if
// it ran, a second copy runs it twice, so it is never one bare press (AGENTS.md,
// consequential presses). A message that never reached the agent needs no
// confirm. The web's failure row shows it as a review, the phone as an alert of
// the same lines.
import type { SwitchLedger } from "./ConsequentialSwitch";
import type { DeliveryFailedNotice } from "@codecast/shared/contracts/deliveryFailed";

export function resendLedger(notice: Pick<DeliveryFailedNotice, "submitted" | "message">): SwitchLedger {
  return {
    name: "Send again",
    subject: notice.message.trim().split("\n")[0],
    shift: null,
    figures: [],
    rows: [
      { k: "Last time", v: notice.submitted ? "Submitted, never echoed" : "Written, never echoed", tone: "warn" },
      { k: "If it ran", v: "It runs a second time", tone: "warn" },
    ],
    confirm: "Send again",
    keep: "Not now",
  };
}
