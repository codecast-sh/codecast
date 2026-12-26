// Delete now on a temporary session (convex sessionDelete.deleteTemporaryNow), through the shared review: the session leaves every
// list at once, its rows go a day later, and Keep brings it back until then. Plain data, built with the active translator.
import type { TranslateFn } from "@codecast/shared/i18n";
import type { SwitchLedger } from "./ConsequentialSwitch";

export function deleteTemporaryLedger(t: TranslateFn, r: { title: string; messages: number; agentRunning?: boolean }): SwitchLedger {
  return {
    name: t("Delete temporary session"),
    subject: r.title || t("This session"),
    shift: null,
    figures: [{ value: String(r.messages), label: t("{count, plural, one {message} other {messages}}", { count: r.messages }), tone: "warn" }],
    rows: [
      { k: t("Hidden"), v: t("At once, on every device") },
      // The key column is six characters wide, so the key is one word and the value says what goes.
      { k: t("Deleted"), v: t("Messages, in 24 hours"), tone: "warn" },
      { k: t("Undo"), v: t("Keep it from Recently expired") },
      // Only a session whose agent is running now has anything to stop: for any other the line would say what is not so.
      ...(r.agentRunning ? [{ k: t("Agent"), v: t("Must be stopped"), tone: "warn" as const }] : []),
    ],
    // The server's own check stays the authority: this only says it now, and lifts itself when the agent stops.
    ...(r.agentRunning ? { blocked: t("Stop the agent first") } : {}),
    confirm: t("Delete now"),
    keep: t("Cancel"),
  };
}

/** A shorter idle limit while sessions run: the limit is one setting, so it moves every running countdown, and some of them to within the
 *  hour. The review states the count and the nearest, and the limit changes only on its confirm. */
export function shortenIdleLedger(t: TranslateFn, r: { count: number; soonest: string; from: string; to: string }): SwitchLedger {
  return {
    name: t("Expire after idle for"),
    subject: t("Temporary sessions"),
    shift: [r.from, r.to],
    figures: [{ value: String(r.count), label: t("{count, plural, one {session expires within the hour} other {sessions expire within the hour}}", { count: r.count }), tone: "warn" }],
    rows: [
      { k: t("Nearest"), v: r.soonest, tone: "warn" },
      { k: t("Applies"), v: t("To running sessions too") },
      { k: t("Undo"), v: t("Keep them from Recently expired") },
    ],
    confirm: t("Shorten the limit"),
    keep: t("Keep {limit}", { limit: r.from }),
  };
}
