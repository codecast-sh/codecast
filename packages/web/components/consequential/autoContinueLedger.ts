// The review before automatic continuing turns on (users.auto_continue_stalled, convex lib/recoverQuietTurn.ts): it
// starts the person's agents with nobody at the keyboard, so it is never one bare press. Turning it off is.
import type { SwitchLedger } from "./ConsequentialSwitch";

export function autoContinueLedger(): SwitchLedger {
  return {
    name: "Continue stalled sessions",
    subject: "Your sessions",
    figures: [{ value: "1", label: "continue per message you send" }],
    rows: [
      { k: "When", v: "A session stops with work left" },
      { k: "Stops again", v: "Goes to Needs You" },
      { k: "Skips", v: "Open questions, and sessions you stopped" },
      { k: "Approves", v: "Nothing, and the agent is told so" },
      { k: "Uses", v: "Your agent accounts", tone: "warn" },
    ],
    stop: "Turn it off here",
    confirm: "Turn on",
  };
}
