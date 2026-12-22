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
      { k: t("Messages deleted"), v: t("In 24 hours"), tone: "warn" },
      { k: t("Undo"), v: t("Keep it from Recently expired") },
      // Only a session whose agent is running now has anything to stop: for any other the line would say what is not so.
      ...(r.agentRunning ? [{ k: t("Agent"), v: t("Must be stopped"), tone: "warn" as const }] : []),
    ],
    confirm: t("Delete now"),
    keep: t("Cancel"),
  };
}
